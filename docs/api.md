# API 接入指南

> English version: [API Guide](api.en.md)（中文版为准）
> 配套：[总体提案](proposal.md)、[架构与授权设计](architecture-auth.md)、[部署与发布](deployment.md)、[出站 Webhook](webhooks.md)

CatalogHound 是 API 优先的产品：管理台能做的每一件事都走同一套 REST API，第三方系统（自研商城、ERP、脚本）也用这套 API 对接。本文是给人看的接入说明——认证、权限、分页、错误与幂等口径都在这里定死；逐端点的请求/响应字段以实例自带的在线 OpenAPI 为准。本文口径对应 v3.2.x（批量修改、保存视图、同步健康与补货提醒 v3.2，多语言内容 v3.1，数据质量、就绪规则与通知 v3.0，连接器 v2.7，采购 v2.6，发货批次与赠品 v2.5，文件通道 v2.2 / v2.4，审单 v2.1，集合 v2.0；其余口径自 v1.4.1 起未变）。

## 1. 概览

- 基础路径：所有接口都在 `/v1` 下，地址形如 `https://<你的域名>/v1/products`。请求与响应均为 JSON（文件上传走 `multipart/form-data`，文件下载除外）。
- 在线 OpenAPI：实例自带机器可读规范与浏览界面——
  - `GET /v1/openapi.json`：OpenAPI 3.0 规范全文；
  - `GET /v1/docs`：Swagger UI。
  - 这两个地址**默认需要登录**（会话 Cookie 或 API 令牌均可），匿名访问回 401。把环境变量 `API_DOCS_PUBLIC=true` 可恢复公开访问（例如内网调试时）。
- 字段细节不在本文重复：每个操作的参数、请求体与响应结构（含主要资源的响应 schema）都在 OpenAPI 里，本文只给分组索引（见第 8 节）。

## 2. 认证

两种身份，二选一：

### 会话 Cookie（浏览器/管理台）

`POST /v1/auth/login` 以用户名+密码登录，成功后服务端下发会话 Cookie（`ch_session`，HttpOnly + Secure + SameSite=Strict，请走 HTTPS），响应体给出 `expiresAt`（会话有效期 12 小时）。账号开了两步验证时，登录第一步之后还要调 `POST /v1/auth/login/second-factor` 提交验证码。

注意强制改密：新建管理员或被重置密码后，账号带 `mustChangePassword` 标记，除改密接口外一切调用回 `403`（code 为 `password_change_required`），先调 `PUT /v1/auth/password` 改密才能继续。

### API 令牌（程序对接）

- 令牌是不透明随机串，形如 `chk_...`（不是 JWT），服务端只存哈希。请求时放在请求头：`Authorization: Bearer chk_...`。
- 在管理台或经 `POST /v1/api-tokens` 创建（需 `tokens.manage` 权限）。**完整令牌只在创建响应里出现一次**，之后只能看到前缀；丢了就吊销重建（`DELETE /v1/api-tokens/{id}`）。
- 令牌的权限 = 创建时选定的权限点集合，且**只能是创建者本人权限的子集**；可设到期时间（`expiresAt`），到期自动失效。
- 令牌与会话用户受同一套权限校验约束，下文「权限」对两者一体适用。

### 读 OpenAPI 里的权限标注

规范里每个操作带两个扩展字段之一：

- `x-required-permissions: ["catalog.read", ...]`：调用方必须持有列出的全部权限点；
- `x-public: true`：公开端点（如登录、健康检查、签名媒体链接、入站 Webhook），不需要登录；
- 两者都没有的操作：登录即可调用，但个别端点在处理器内另有校验——这类特殊端点在第 3 节逐个点名，以那里的口径为准。

## 3. 权限模型速览

授权是四层里的 API 层：身份（用户或令牌）→ 角色/权限集合 → **权限点**。全站共 25 个权限点：

| 权限点 | 含义 |
|---|---|
| `catalog.read` | 查看产品库 |
| `catalog.write` | 编辑商品、变体与媒体 |
| `catalog.publish` | 发布商品版本 |
| `catalog.structure` | 管理类目、属性与模板 |
| `collections.read` | 查看集合（v2.0） |
| `collections.write` | 创建、编辑集合及其成员与规则（v2.0） |
| `purchasing.read` | 查看供应商与采购单（v2.6） |
| `purchasing.write` | 管理供应商与采购单（v2.6；登记到货也可用 inventory.write） |
| `inventory.read` | 查看库存、台账与仓位 |
| `inventory.write` | 记库存流水（入库、盘点、出库等） |
| `inventory.locations` | 管理仓位 |
| `pricing.write` | 编辑价格 |
| `sync.operate` | 触发同步任务、处理同步冲突 |
| `orders.read` | 查看从渠道拉回的订单 |
| `orders.fulfill` | 标记发货并把运单回传渠道 |
| `orders.review` | 审单：放行/驳回被拦截的订单、管理审单规则（v2.1） |
| `customers.read` | 查看客户及其联系方式 |
| `customers.write` | 编辑客户标签与备注 |
| `webhooks.manage` | 管理出站 Webhook |
| `channels.manage` | 管理渠道连接与凭证 |
| `users.manage` | 管理管理员账号 |
| `roles.manage` | 管理角色与权限 |
| `tokens.manage` | 管理 API 令牌 |
| `audit.read` | 查看审计日志 |
| `settings.manage` | 管理系统设置 |

预置六个角色（可在管理台自定义角色、调整组合）：

| 角色 | 权限 |
|---|---|
| `super_admin` | 全部（`*`） |
| `admin` | 除 `roles.manage` 外的全部 24 个（角色管理保留给 super_admin） |
| `editor` | catalog.read / catalog.write / catalog.publish / pricing.write / inventory.read / collections.read / collections.write / purchasing.read / purchasing.write |
| `warehouse` | catalog.read / inventory.read / inventory.write / orders.read / orders.fulfill / purchasing.read |
| `sync_operator` | catalog.read / inventory.read / orders.read / orders.fulfill / orders.review / customers.read / sync.operate / collections.read / purchasing.read |
| `readonly` | catalog.read / inventory.read / orders.read / collections.read / purchasing.read |

权限不足统一回 `403`，`details.missing` 列出所缺权限点。

### 特殊端点（不按单一权限点走）

- `GET /v1/settings`：持 `settings.manage` 回**全量**设置（含全局两步验证策略）；其余任何已认证身份只回展示子集 `{timezone, defaultCurrency, completenessThreshold, defaultLocale, contentLocales}`。写设置（`PUT`）始终要 `settings.manage`。
- `GET /v1/dashboard`：按分区设门——每个数据分区要对应的读权限（inventory.read / orders.read / customers.read / sync.operate / channels.manage / webhooks.manage / settings.manage），只回你有权看的分区；一个分区都无权时回 `403`（`details.missing` 列出全部分区权限），不再回空壳 200。
- 渠道连接的**读**（列表、详情、映射、渠道地点）：`channels.manage` 或 `sync.operate` 任一即可；写与测试连接只许 `channels.manage`。触发同步（sync/* 端点）只许 `sync.operate`。
- 同步冲突列表（`GET /v1/sync/conflicts`）：`sync.operate` 或 `channels.manage`；`GET /v1/sync/summary` 登录即可，但没有上述两个权限时计数恒为 0。
- 任务（jobs）按**数据范围**：任务只对创建者本人、以及持 `sync.operate` 或 `audit.read` 的身份可见（列表、详情、日志）；看不见的任务一律按不存在回 404。任务产出文件（导出 CSV、导入回执等）的下载更严：仅创建者本人或持 `users.manage` 的管理员，其余身份回 404。取消/重试任务：创建者本人或持 `sync.operate`。
- 导入/导出（`POST /v1/imports`、`/v1/exports`）按实体校验：导入要该实体的写权限（商品 `catalog.write`、库存 `inventory.write`、价格 `pricing.write`），导出要读权限（商品 `catalog.read`、库存 `inventory.read`、价格 `catalog.read`）。

## 4. 分页与列表口径

全站列表只有两套口径：

### 分页信封族

响应形状统一为：

```json
{ "data": [ ... ], "page": 1, "pageSize": 20, "total": 137 }
```

查询参数统一为 `page`（默认 1）、`pageSize`（默认 20，最大 200）、`sort`（字段名，前缀 `-` 表示降序，如 `sort=-updatedAt`；不在该端点白名单内的字段回落默认排序，不报错），外加各端点自己的筛选参数（见 OpenAPI）。

端点：`GET /v1/products`、`/v1/categories`、`/v1/attributes`、`/v1/locations`、`/v1/media`、`/v1/users`、`/v1/audit-logs`、`/v1/prices`、`/v1/inventory/levels`、`/v1/inventory/movements`、`/v1/orders`、`/v1/customers`、`/v1/jobs`、`/v1/sync/conflicts`、`/v1/channels/connections`。

### 裸数组族（小型参考数据）

响应就是 JSON 数组，没有信封、没有 total，也不接受分页参数。端点：`GET /v1/roles`、`/v1/permissions`、`/v1/api-tokens`、`/v1/channels/platforms`、`/v1/webhook-topics`、`/v1/webhook-subscriptions`。

### 通则

两族对**未知查询参数一律回 422**（`validation_failed`，details 会点名多余参数，如 `property limit should not exist`）——传错参数名不会被静默忽略，客户端请按 OpenAPI 的参数表传参。请求体同理启用字段白名单，未知字段回 422。

## 5. 错误契约

所有错误响应是同一个信封：

```json
{ "error": { "code": "validation_failed", "message": "Request validation failed", "details": [ "quantity must be an integer" ] } }
```

`details` 可缺省。它的形态有两种：**校验类错误是字符串数组**（逐条字段消息）；**领域类错误是对象**（如 403 的 `{ "missing": ["catalog.write"] }`、库存校验的 `{ "lines": [...] }`）。客户端解析时按 code 分流，不要假设 details 恒为一种形态。

| 状态码 | code（常见值） | 何时 |
|---|---|---|
| 400 | `invalid_json` | 请求体不是合法 JSON，或给 JSON 路由发了表单等其他 Content-Type |
| 401 | `unauthorized` | 未登录 / 会话过期 / 令牌无效 |
| 403 | `forbidden` | 权限不足（`details.missing` 列明所缺权限点）；另有强制改密未完成时的 `password_change_required` |
| 404 | `not_found` | 资源不存在——包括「存在但对你不可见」的情形（如他人的任务），不泄漏存在性 |
| 409 | `idempotency_in_progress` 等 | 状态冲突：同一幂等键的请求还在处理中 |
| 413 | `payload_too_large` | 请求体过大（如导入文件超过 20 MB） |
| 422 | `validation_failed` | 字段校验失败；同类还有 `idempotency_key_reused`（幂等键被用于不同请求）、`inventory_rejected` 等领域校验码 |
| 429 | `too_many_requests` | 登录连续失败触发限流，message 给出需等待的秒数 |

## 6. 幂等与并发

- **所有已认证的写请求**（POST / PUT / PATCH / DELETE）都可带 `Idempotency-Key` 请求头（最长 128 字符，超长回 422）。服务端按「调用者 + 键」记录首次执行结果 24 小时：
  - 同键 + 同请求体重试 → 直接重放首次响应（状态码与响应体一致），响应头带 `Idempotent-Replayed: true`，处理器不会重复执行；
  - 同键 + 不同请求体 → `422 idempotency_key_reused`；
  - 首次请求还在处理中又来同键请求 → `409 idempotency_in_progress`；
  - 首次结果是 5xx 时不落记录，键被释放，可安全重试；4xx 结果会落记录并重放。
- **文件上传**同样支持 `Idempotency-Key`，且文件内容（文件名、类型与字节的哈希）计入请求指纹——同键换文件会被判为不同请求。
- **媒体上传按内容去重**：`POST /v1/media` 对相同字节的文件重复上传，直接返回已有资产（响应带 `deduplicated: true`），不产生副本。
- 库存记账（`POST /v1/inventory/movements`）是改库存的唯一入口，强烈建议带 `Idempotency-Key`，网络重试不会重复入账。

## 7. 标量口径

- **金额**：价格类字段（amount、compareAtAmount 等）是十进制字符串，如 `"19.90"`；服务端也接受 JSON 数字（`19.9`），两种写法等价。回读恒为字符串。
- **数量**：库存流水与发货的数量字段接受整数，也接受整数型字符串（`"7"` 可以，`"7.5"` 回 422）。
- **币种**：`currency` 是 ISO 4217 字符串，如 `"USD"`、`"SGD"`（曾被 OpenAPI 误标为 object，v1.4.x 已修正为 string）。
- **布尔与时间**：JSON 原生布尔；时间一律 ISO 8601 UTC 字符串。

## 8. 端点分组索引

方法 + 路径 + 用途 + 所需权限。「登录」= 任一已认证身份（会话或令牌）；细节查在线 OpenAPI。

### 认证与会话

| 端点 | 用途 | 权限 |
|---|---|---|
| `POST /v1/auth/login` | 用户名+密码登录，下发会话 Cookie | 公开 |
| `POST /v1/auth/login/second-factor` | 登录第二步：提交两步验证码 | 公开 |
| `POST /v1/auth/logout` | 登出 | 登录 |
| `GET /v1/auth/me` | 当前身份与权限 | 登录 |
| `PUT /v1/auth/password` | 改自己的密码（强制改密走这里） | 登录 |
| `GET /v1/auth/sessions` | 我的登录会话/设备 | 登录 |
| `DELETE /v1/auth/sessions` | 注销我的其他会话 | 登录 |
| `DELETE /v1/auth/sessions/{id}` | 注销指定会话 | 登录 |
| `GET /v1/auth/two-factor` | 我的两步验证状态 | 登录 |
| `POST /v1/auth/two-factor/setup` | 开始绑定两步验证 | 登录 |
| `POST /v1/auth/two-factor/enable` | 确认启用两步验证 | 登录 |
| `DELETE /v1/auth/two-factor` | 解绑我的两步验证 | 登录 |

### 用户、角色与令牌

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/users` | 管理员列表（分页信封） | users.manage |
| `POST /v1/users` | 新建管理员 | users.manage |
| `GET /v1/users/{id}` | 管理员详情 | users.manage |
| `PATCH /v1/users/{id}` | 改管理员（角色、启停等） | users.manage |
| `PUT /v1/users/{id}/password` | 重置指定用户密码 | users.manage |
| `DELETE /v1/users/{id}/two-factor` | 清除指定用户的两步验证 | users.manage |
| `GET /v1/roles` | 角色列表（裸数组） | users.manage |
| `POST /v1/roles` | 新建自定义角色 | roles.manage |
| `GET /v1/roles/{id}` | 角色详情 | users.manage |
| `PATCH /v1/roles/{id}` | 改角色权限组合 | roles.manage |
| `DELETE /v1/roles/{id}` | 删角色 | roles.manage |
| `GET /v1/permissions` | 全部权限点清单（裸数组） | 登录 |
| `GET /v1/api-tokens` | 令牌列表（裸数组，只含前缀） | tokens.manage |
| `POST /v1/api-tokens` | 建令牌（完整串只回这一次） | tokens.manage |
| `DELETE /v1/api-tokens/{id}` | 吊销令牌 | tokens.manage |

### 设置与总览

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/settings` | 读设置（全量或展示子集，见第 3 节） | 登录（全量要 settings.manage） |
| `PUT /v1/settings` | 改设置 | settings.manage |
| `GET /v1/stats` | 库统计（商品/SKU/发布数等） | catalog.read |
| `GET /v1/dashboard` | 仪表盘分区数据（按分区权限回子集） | 登录 + 任一分区权限 |
| `GET /v1/health` | 健康检查 | 公开 |

### 类目与属性

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/categories` | 类目树列表（分页信封） | catalog.read |
| `POST /v1/categories` | 建类目 | catalog.structure |
| `GET /v1/categories/{id}` | 类目详情 | catalog.read |
| `PATCH /v1/categories/{id}` | 改类目 | catalog.structure |
| `POST /v1/categories/{id}/archive` / `/restore` | 归档 / 恢复类目 | catalog.structure |
| `GET /v1/categories/{id}/attributes` | 类目绑定的属性定义 | catalog.read |
| `PUT /v1/categories/{id}/attributes` | 设置类目属性绑定 | catalog.structure |
| `GET /v1/categories/{id}/template` | 类目生效的属性模板 | catalog.read |
| `GET /v1/attributes` | 属性定义列表（分页信封） | catalog.read |
| `POST /v1/attributes` | 建属性定义 | catalog.structure |
| `GET /v1/attributes/{id}` | 属性详情 | catalog.read |
| `PATCH /v1/attributes/{id}` | 改属性 | catalog.structure |
| `POST /v1/attributes/{id}/archive` / `/restore` | 归档 / 恢复属性 | catalog.structure |

### 集合（v2.0）

集合是商家自定义的陈列分组（一个产品可进多个集合），与类目树正交：类目回答「是什么」（单值），集合回答「在哪儿卖/被推」（多对多）。成员两种形态互斥：手工名单（`manual`）或规则（`rule`，规则列表 + `all`/`any`，不嵌套）。规则字段：`title`、`brand`、`category`（`equals`/`not_equals`/`within`/`not_within`，within 含子类目）、`price`、`compare_at_price`（按产品库默认币种，任一在售变体满足即命中）、`inventory_available`（全部变体、全部仓位可售量合计）、`on_sale`。规则在 SQL 层现算，预览、同步、计数口径一致。

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/collections` | 集合列表（分页信封；含成员数与各店铺同步状态摘要；`q`/`status`/`membershipMode` 过滤） | collections.read |
| `POST /v1/collections` | 新建（可带 `productIds` 或 `rules`） | collections.write |
| `POST /v1/collections/preview` | 按未保存的规则求值预览 | collections.read |
| `GET /v1/collections/{id}` | 详情（含规则与成员数） | collections.read |
| `PATCH /v1/collections/{id}` | 改标题、描述、图、排序（带 `lockVersion` 乐观锁） | collections.write |
| `DELETE /v1/collections/{id}` | 归档（不删店铺侧集合） | collections.write |
| `POST /v1/collections/{id}/restore` | 恢复 | collections.write |
| `GET /v1/collections/{id}/members` | 成员（手工名单，或规则当前结果；分页信封） | collections.read |
| `PUT` / `POST /v1/collections/{id}/members` | 整体替换 / 批量添加手工成员 | collections.write |
| `DELETE /v1/collections/{id}/members/{productId}` | 移除成员 | collections.write |
| `POST /v1/collections/{id}/members/reorder` | 把给定成员按序排到最前 | collections.write |
| `PUT /v1/collections/{id}/rules` | 设置规则；`membershipMode` 切换即显式转换（rule→manual 把当前结果物化为名单，manual→rule 清空名单，均记审计） | collections.write |
| `POST /v1/collections/{id}/preview` | 规则预览（命中数 + 分页名单） | collections.read |
| `GET /v1/collections/{id}/channels` | 各连接的同步模式三态（`rules` 规则同步 / `materialized` 物化同步 / `none` 不同步）与原因 | collections.read |
| `POST /v1/collections/{id}/channels/{connectionId}` | 开始同步到该店铺（下一次推送时在店铺建集合） | sync.operate |
| `DELETE /v1/collections/{id}/channels/{connectionId}` | 停止同步（解除接管；店铺侧集合原样保留；`?archiveLocal=true` 另需 collections.write） | sync.operate |
| `POST /v1/collections/{id}/channels/{connectionId}/delete-remote` | 删除店铺侧集合（危险操作，异步任务） | channels.manage |
| `POST /v1/channels/connections/{id}/sync/collections` | 推送已同步的集合（异步任务） | sync.operate |
| `POST /v1/channels/connections/{id}/collections/discover` | 列出店铺集合，供挑选接管（异步任务，结果在任务 result） | sync.operate |
| `POST /v1/channels/connections/{id}/collections/adopt` | 接管所选店铺集合（认领已有集合或新建） | sync.operate + collections.write |

WooCommerce（v2.3 起）：Woo 没有集合对象，集合落在商品类目里——CatalogHound 在顶层建一个保留根类目 `CatalogHound Collections`（slug `ch-collections`），每个集合是它的直接子类目，成员即挂了该子类目的商品。Woo 不能按规则算成员、不保存类目内商品顺序、类目描述为纯文本：所以在 Woo 上集合一律物化同步（推成员名单），排序不同步，描述按纯文本推送。分类导入跳过保留根整棵子树，集合拉取只读保留根的直接子类目；商品推送不改商品类目；保留根被删会自动重建。

同步口径与商品一致：产品库为准；只有店铺侧改了 → 覆盖并记日志；两边都改成不同值 → 进冲突队列（`objectType: "collection"`，字段 `title`/`descriptionHtml`/`sortMode`/`rules`）。未接管的店铺集合不读不写；未关联到产品库的店铺产品不参与成员比较、不会被移除。

### 商品、变体与媒体

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/products` | 商品列表（分页信封，可按状态/类目/品牌等筛） | catalog.read |
| `POST /v1/products` | 建商品 | catalog.write |
| `POST /v1/products/batch-update` | 批量更新商品字段 | catalog.write |
| `GET /v1/products/{id}` | 商品详情（含变体、媒体、库存汇总） | catalog.read |
| `PATCH /v1/products/{id}` | 改商品 | catalog.write |
| `POST /v1/products/{id}/archive` / `/restore` | 归档 / 恢复商品 | catalog.write |
| `POST /v1/products/{id}/publish` | 发布（生成已发布快照） | catalog.publish |
| `GET /v1/products/{id}/published` | 当前已发布快照 | catalog.read |
| `GET /v1/products/{id}/versions` | 发布版本列表 | catalog.read |
| `GET /v1/products/{id}/versions/{no}` | 指定版本快照 | catalog.read |
| `PUT /v1/products/{id}/media` | 设置商品图片集与变体关联 | catalog.write |
| `GET /v1/products/{id}/channels` | 商品在各渠道的映射与同步状态 | catalog.read |
| `POST /v1/products/{id}/variants` | 给商品加变体 | catalog.write |
| `GET /v1/variants/{id}` | 变体详情 | catalog.read |
| `PATCH /v1/variants/{id}` | 改变体 | catalog.write |
| `POST /v1/variants/{id}/archive` / `/restore` | 归档 / 恢复变体 | catalog.write |
| `GET /v1/variants/by-sku/{sku}` | 按 SKU 查变体 | catalog.read |
| `GET /v1/variants/{id}/prices` | 变体价格 | catalog.read |
| `PUT /v1/variants/{id}/prices` | 设变体价格 | pricing.write |
| `GET /v1/media` | 媒体库列表（分页信封） | catalog.read |
| `POST /v1/media` | 上传媒体（内容哈希去重） | catalog.write |
| `GET /v1/media/{id}` | 媒体资产详情 | catalog.read |
| `PATCH /v1/media/{id}` | 改媒体（如文件名/说明） | catalog.write |
| `GET /v1/media/{id}/file` | 下载媒体原文件 | catalog.read |
| `GET /v1/media/{id}/public`、`/public/{filename}` | 带签名参数的公开图片链接（给渠道店铺取图） | 公开（验签） |
| `GET /v1/metafields` | 查元字段（按归属对象） | catalog.read |
| `PUT /v1/metafields` | 设置元字段 | catalog.write |
| `DELETE /v1/metafields/{id}` | 删元字段 | catalog.write |

### 库存与价格

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/locations` | 仓位列表（分页信封） | inventory.read |
| `POST /v1/locations` | 建仓位 | inventory.locations |
| `GET /v1/locations/{id}` | 仓位详情 | inventory.read |
| `PATCH /v1/locations/{id}` | 改仓位 | inventory.locations |
| `POST /v1/locations/{id}/archive` / `/restore` | 归档 / 恢复仓位 | inventory.locations |
| `GET /v1/inventory/levels` | 各仓位库存量（分页信封） | inventory.read |
| `POST /v1/inventory/movements` | 记一笔库存流水（改库存的唯一入口） | inventory.write |
| `GET /v1/inventory/movements` | 库存台账（分页信封） | inventory.read |
| `GET /v1/inventory/movements/{id}` | 单笔流水详情 | inventory.read |
| `GET /v1/inventory/skus/{sku}` | 按 SKU 查库存 | inventory.read |
| `PATCH /v1/inventory/items/{id}` | 更新单个库存项 | inventory.write |
| `GET /v1/inventory/verify` | 账本一致性校验 | inventory.read |
| `GET /v1/prices` | 价格列表（分页信封） | catalog.read |
| `POST /v1/prices/batch` | 批量设价 | pricing.write |

### 订单与客户

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/orders` | 订单列表（分页信封；`reviewStatus` 可过滤审单状态） | orders.read |
| `GET /v1/orders/{id}` | 订单详情（含审单状态、拦截原因、`timeline` 时间线、买家留言 `note`） | orders.read |
| `POST /v1/orders/{id}/fulfillments` | 发货并回传渠道（审单未放行的订单回 422） | orders.fulfill |
| `POST /v1/orders/{id}/fulfillments/{fulfillmentId}/retry` | 重发一次失败的发货（v3.0；订单行已变得放不下时回 422，请另建发货） | orders.fulfill |
| `GET /v1/customers` | 客户列表（分页信封） | customers.read |
| `GET /v1/customers/{id}` | 客户详情 | customers.read |
| `PATCH /v1/customers/{id}` | 改客户标签/备注 | customers.write |

### 审单（v2.1）

订单首次拉回时按已启用的规则检查一次：命中任一规则 → `held`（待审），否则 `auto_approved`；拉回时已发货或已取消的订单为 `not_required`；升级前已有的订单为 `approved`。只有 `auto_approved` / `approved` / `not_required` 可发货。审单只卡发货：库存仍在拉回时占用（口径不变），不改渠道订单；驳回后请到店铺后台取消，取消拉回后库存自动释放。没有启用的规则时不拦截任何订单。

规则是固定类型 + 参数（不做表达式）：`amount_over {amount, currency}`、`risk_words {words[], fields[name|address|note|email]}`、`incomplete_address {require[name|address1|city|zip|country|phone], allowNoAddress}`、`duplicate_order {withinHours}`（同一买家在时间窗内下同样商品）、`stock_problem {unmatchedLines, stockErrors, oversold}`、`always_review {connectionIds[], customerIds[], customerTags[]}`。

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/order-review/rules` | 规则列表（裸数组） | orders.review |
| `POST /v1/order-review/rules` | 新建规则 | orders.review |
| `PATCH /v1/order-review/rules/{id}` | 改规则（名称、启用、参数、顺序） | orders.review |
| `DELETE /v1/order-review/rules/{id}` | 删规则（已拦截订单不变） | orders.review |
| `GET /v1/order-review/queue` | 待审队列（分页信封；`type` 按规则类型分组，`status=held|rejected`） | orders.review |
| `GET /v1/order-review/summary` | 待审数及按规则类型计数 | orders.read |
| `POST /v1/order-review/approve` | 批量放行（`orderIds`，`note` 可选；已驳回的也可放行） | orders.review |
| `POST /v1/order-review/reject` | 批量驳回（`orderIds`，`note` 必填，写入订单时间线） | orders.review |

### 渠道连接器（v2.7；协议 v1 自 v2.7.3 冻结）

平台 `connector`：通过独立的连接器进程接入未内置的平台，协议见 [connectors.md](connectors.md)。连接的能力取自连接器自述（测试连接时读取并保存）。连接器报告变化：`POST /v1/channels/connections/{id}/events`（`{"type":"orders.changed"}`，需 sync.operate，返回 202，随后拉单）。

### 采购（v2.6）

只做单据：供应商档案、采购单、分批到货；不做应付、付款、发票、税务、审批与比价。库存只走台账：采购单**下单**时各行数量记为收货仓的在途（`incoming`）；**到货**按行分批登记，每次一条 `receive` 流水把在途转为在库（若在途被手工调低，差额直接入库）；到货不得超过未到数量（超收先改单）；已下单的单改数量时按差额调整在途，不得低于已到数量；**取消**释放未到部分的在途，已到货保留。状态：`draft` → `ordered` → `partially_received` → `received`，或 `cancelled`。

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/suppliers` | 供应商列表（分页信封；`q`、`includeArchived`） | purchasing.read |
| `POST /v1/suppliers`、`PATCH /v1/suppliers/{id}` | 建 / 改供应商（编码不可改） | purchasing.write |
| `POST /v1/suppliers/{id}/archive` / `/restore` | 归档 / 恢复 | purchasing.write |
| `GET /v1/purchase-orders` | 采购单列表（分页信封；`status`（含 `open`）、`supplierId`、`q`） | purchasing.read |
| `POST /v1/purchase-orders` | 建草稿（行：`sku`、`quantity`、`unitCost`） | purchasing.write |
| `GET /v1/purchase-orders/{id}` | 详情（行、已到、未到、到货记录） | purchasing.read |
| `PATCH /v1/purchase-orders/{id}` | 改单（`lockVersion` 乐观锁；行整体替换） | purchasing.write |
| `POST /v1/purchase-orders/{id}/order` | 下单（记在途） | purchasing.write |
| `POST /v1/purchase-orders/{id}/receive` | 登记到货（`lines`：`lineId` 或 `sku` + `quantity`） | purchasing.write 或 inventory.write |
| `POST /v1/purchase-orders/{id}/cancel` | 取消（释放未到在途） | purchasing.write |

### 发货：分仓、合单拆单、赠品（v2.5）

全部在本地，不改店铺订单本体。**分仓**：订单行可指定发货仓（`locationId`，缺省为订单仓）；改仓时库存占用随之移动（旧仓 release、新仓 commit，走台账）；建议仓是库存够的最高优先级仓。**发货批次**：审单已放行、尚待发货的订单行按「仓库 + 买家/地址」分组——同一买家同一地址的多张订单合为一个批次，一张订单分在两个仓的行拆成两个批次；批次发货时对每张订单各记一次（部分）发货并带同一运单，店铺订单经既有回传落到店铺。**赠品**：赠品规则（订单金额超过 / 含指定 SKU）在订单首次拉回时判定一次；赠品是本地行，占用并随订单发出库存，不写回店铺；订单取消则释放，订单全部发货时一并发出。

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/shipping/suggestions` | 待发货行：当前仓、建议仓、各仓可售量（`orderIds` 可选，逗号分隔） | orders.read |
| `POST /v1/orders/{id}/lines/{lineId}/location` | 订单行改仓（占用随之移动） | orders.fulfill |
| `POST /v1/orders/{id}/gifts/{giftId}/location` | 赠品改仓 | orders.fulfill |
| `POST /v1/shipping/batches/plan` | 生成发货批次（`orderIds` 可选） | orders.fulfill |
| `GET /v1/shipping/batches` | 批次列表（分页信封；`status`） | orders.read |
| `GET /v1/shipping/batches/{id}` | 批次详情 | orders.read |
| `POST /v1/shipping/batches/{id}/ship` | 批次发货（运单信息） | orders.fulfill |
| `DELETE /v1/shipping/batches/{id}` | 取消未发货批次（行回到待发货） | orders.fulfill |
| `GET` / `POST /v1/gift-rules`、`PATCH` / `DELETE /v1/gift-rules/{id}` | 赠品规则 | orders.review |

### 渠道与同步

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/channels/platforms` | 支持的平台清单（裸数组） | 登录 |
| `GET /v1/channels/connections` | 连接列表（分页信封，凭证只露掩码） | channels.manage 或 sync.operate |
| `POST /v1/channels/connections` | 建连接 | channels.manage |
| `GET /v1/channels/connections/{id}` | 连接详情 | channels.manage 或 sync.operate |
| `PATCH /v1/channels/connections/{id}` | 改连接（凭证、地点映射等） | channels.manage |
| `DELETE /v1/channels/connections/{id}` | 删连接 | channels.manage |
| `POST /v1/channels/connections/{id}/enable` / `/disable` | 启用 / 停用连接 | channels.manage |
| `POST /v1/channels/connections/{id}/test` | 测试连接 | channels.manage |
| `GET /v1/channels/connections/{id}/mappings` | 连接的外部 ID 映射 | channels.manage 或 sync.operate |
| `GET /v1/channels/connections/{id}/remote-locations` | 渠道侧地点列表 | channels.manage 或 sync.operate |
| `PUT /v1/channels/connections/{id}/sync-settings` | 改同步设置（币种、开关等） | channels.manage |
| `POST /v1/channels/connections/{id}/webhooks` | 在渠道注册订单 Webhook（需 PUBLIC_URL） | channels.manage |
| `POST /v1/channels/connections/{id}/sync/products` | 推送商品（异步任务） | sync.operate |
| `POST /v1/channels/connections/{id}/sync/inventory` | 推送库存（异步任务） | sync.operate |
| `POST /v1/channels/connections/{id}/sync/orders` | 拉取订单（异步任务） | sync.operate |
| `POST /v1/channels/connections/{id}/sync/link` | 拉取并关联/导入商品（异步任务） | sync.operate |
| `POST /v1/channels/connections/{id}/sync/translations` | 从店铺拉取翻译，填入产品库中为空的字段（异步任务，v3.1） | sync.operate |
| `GET /v1/sync/conflicts` | 同步冲突队列（分页信封） | sync.operate 或 channels.manage |
| `POST /v1/sync/conflicts/{id}/resolve` | 裁决一条冲突 | sync.operate |
| `GET /v1/sync/summary` | 同步概况计数 | 登录（无权限时计数为 0） |

### 数据质量与渠道就绪（v3.0）

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/readiness/summary` | 每个接收商品的连接：就绪 / 有警告 / 被阻止 的商品数（裸数组） | catalog.read |
| `GET /v1/products/{id}/readiness` | 一个商品对每个连接的就绪状态与问题 | catalog.read |
| `GET /v1/channels/connections/{id}/readiness-rules` | 连接的就绪规则（首次读取时按平台写入出厂规则） | catalog.read |
| `PUT /v1/channels/connections/{id}/readiness-rules` | 整体替换规则（`{rules:[{check,severity,categoryId,params,enabled}]}`）；同一检查项 + 同一范围不能重复 | channels.manage |
| `POST /v1/channels/connections/{id}/readiness-rules/reset` | 恢复出厂规则 | channels.manage |
| `GET /v1/quality/health` | 数据健康扫描：重复条码、未用素材、过期草稿（`staleDraftDays`，默认 90）、≤0 价格、无类目商品；只读 | catalog.read |
| `POST /v1/quality/fixes` | 确认后的清理：`{action: archive_media \| archive_drafts, ids}`，逐条复核、归档并审计，回 `{done, skipped}` | catalog.write |

- 检查项 `check`：`title` `description`（`params.minLength`）`images`（`params.min`）`variants` `price`（`params.currency`，默认店铺币种；≤0 视为缺失）`barcode` `weight` `category` `brand` `completeness`（`params.min`）。`severity`：`block` 阻止同步、`warn` 只标记。类目规则覆盖同一检查项的通用规则（最深的类目优先），停用的类目规则在该类目下关掉此检查。
- 商品列表 `GET /v1/products` 新增 `readinessConnectionId` + `readiness`（`ready` `warning` `blocked` `not_ready`）筛选；`withReadiness=true` 时每行带 `readiness: [{connectionId, status, issues}]`。
- 推送商品时（手动与自动），被阻止的商品不发送：任务结果的 `blocked` 计数和 `blockedProducts`（商品、编码、问题）列出原因；`conflictsOpened` 是本次新开的冲突数。

### 多语言内容（v3.1）

- **设置**：`defaultLocale`（产品字段所用的主语言，默认 `en`）和 `contentLocales`（最多 30 个 BCP 47 代码，如 `["fr","de","pt-BR"]`；代码会规范化，主语言不能在其中）。移除某语言后 API 不再返回它的翻译，但数据保留。
- **产品**：新增主字段 `seoTitle`（≤255）和 `seoDescription`（≤1024）。`GET /v1/products/{id}` 返回当前内容语言的 `translations: {<语言>: {name, description, seoTitle, seoDescription}}`。`POST`/`PATCH` 接受同样结构的 `translations`：每个语言只改给出的字段；`null` 或空值清空字段，所有字段都为空的语言会被删除，`{<语言>: null}` 直接删除。不是内容语言的代码会被拒绝（422）。翻译属于草稿：发布后进入发布快照（`/published`、`/versions/{no}`），并记入审计。
- **推送**：产品写入后，其已发布翻译会发给连接具备 `product.translations` 能力的店铺（Shopify：需要 `read_locales` 与 `write_translations` 权限）。只发店铺已有的语言（店铺无法列出语言时逐个尝试并报告店铺的答复）；只发主值已填的字段；在产品库中清空的字段会从店铺删除。未变化的翻译不重发。翻译问题不会让产品推送失败：任务结果统计 `translationsSent` 和 `translationProblems`，任务日志说明原因。不具备该能力的店铺（WooCommerce）只在日志中提示一次“翻译不发送”。
- **拉取**（`sync/translations`）：对已关联、未归档的产品，只用店铺内容填充产品库中**为空**的翻译字段（绝不覆盖）；结果 `{checked, updated, fieldsFilled, failed, errors}`。之后发布才会继续发往其他店铺。
- **就绪规则**：新检查项 `translations`（`params.locales`，默认全部内容语言）：要求有翻译后的名称；主描述不为空时还要求翻译后的描述。问题的 `detail.missing` 为 `[{locale, fields}]`。
- **文件**：通用产品 CSV/XLSX 新增可选列 `seo_title`、`seo_description` 和 `<字段>@<语言>`（`name@fr`、`description@fr`、`seo_title@fr`、`seo_description@fr`）；有产品含这些值时导出才带这些列（或在 `columns` 中指定 `seo` / `translations`）；导入时空单元格不改动已有值。映射器能识别 `Title (fr)`、`Description [pt-BR]` 这类表头。
- `GET /v1/products?withPrices=true[&priceCurrency=EUR]`：每行附带其启用变体的 `prices: [{variantId, sku, currency, amount, compareAtAmount}]`（默认产品库币种），供列表内联改价使用；保存用 `POST /v1/prices/batch`。

### 批量修改、保存视图、同步健康、补货提醒（v3.2）

| 接口 | 用途 | 权限 |
|---|---|---|
| `POST /v1/bulk/preview` | 预演批量修改，不保存：`{operation, productIds}` → `{summary:{items, changes, unchanged, errors, products}, items}`；每项有 `key`、`kind`、`label`、`before`、`after`、`status`（`change` / `same` / `error`）、`message` 和 `fingerprint` | 按操作（见下） |
| `POST /v1/bulk/apply` | 作为一个批次执行：`{operation, productIds, expected}`，`expected` 为 项 `key` → 预览返回的 `fingerprint`；预览后值或锁版本已变的项被拒绝（“Changed since the preview”），其余照常执行。返回批次及明细 | 按操作 |
| `GET /v1/bulk/batches` | 批次记录（分页；可按 `operation` 过滤）：操作人、行数、成功、失败、状态 `done` / `partial` / `failed` / `undone` / `partly_undone`、`undoable` | catalog.read |
| `GET /v1/bulk/batches/{id}` | 单个批次及每一项（前 / 后 / 状态 / 信息） | catalog.read |
| `POST /v1/bulk/batches/{id}/retry` | 对失败项所属商品重跑该操作（新批次，带 `retryOf`） | 按操作 |
| `POST /v1/bulk/batches/{id}/undo` | 按倒序恢复修改前的值。之后又被改动的项为 `kept`；发布和推送不撤销；库存以 `correction` 流水冲回。附 `undoResult: {undone, kept, failed}` | 按操作 |
| `GET /v1/views?list=products\|orders\|inventory` | 本人的保存视图（筛选 `query`、列设置 `columns`、`isDefault`） | 登录用户（API 令牌不可用） |
| `POST /v1/views`、`PATCH /v1/views/{id}`、`DELETE /v1/views/{id}` | 保存 / 修改 / 删除视图（同一列表内名称唯一、只有一个默认、最多 50 个）；`DELETE` 返回被删视图以便重建（撤销） | 登录用户 |
| `GET /v1/reorder-points` | 补货点及 `available`、`incoming`、`projected`、`below`、`suggestedQuantity`、供应商（自身设置或上次采购的，`supplierFromHistory`）；过滤 `q`、`locationId`、`below=true` | inventory.read |
| `PUT /v1/reorder-points` | `{items:[{sku, locationId, minQuantity, reorderQuantity?, supplierId?}]}`，全部成功或全部不改；`minQuantity: null` 删除；返回 `{set, removed}` | inventory.write |
| `POST /v1/reorder/purchase-orders` | `{items:[{sku, locationId, quantity, supplierId}]}` → 按供应商和仓库生成采购单草稿，单价取上次采购价；不会下单 | purchasing.write |
| `GET /v1/sync/health?days=7` | 每个连接：`state`（`healthy` / `attention` / `failing` / `disabled`）、最近连接测试、连接器 describe（协议、能力）、任务（总数 / 成功 / 失败 / 进行中 / `successRate`）、最近任务与最近成功、主要失败原因、最近失败任务和发货回传失败（均可重试）、未处理冲突、未就绪商品 | sync.operate 或 channels.manage |

- **操作**（`operation.type`）：`edit`（表格：`{currency?, rows:[{productId, name?, brand?, categoryId?, tags?, prices?:[{variantId, amount}]}]}`；catalog.write 和/或 pricing.write）、`price`（`{currency, field: price|compareAt, mode: percent|amount|set, value, rounding: none|00|99|95}`；pricing.write）、`stock`（`{locationId, mode: add|subtract|set, quantity, reason, note?}`，原因必填，走库存流水；inventory.write）、`fields`（`{categoryId?, brand?, addTags?, removeTags?, attributes?, replace?:{field: name|description, find, replace, matchCase?}}`；catalog.write；SKU 编码不可批量修改）、`status`（`{action: publish|archive|restore}`；发布需 catalog.publish）、`collection`（`{collectionId, action: add|remove}`，仅手动集合；collections.write）、`push`（`{connectionId}`，一个同步任务；sync.operate）。每次最多 500 个商品，同步执行；每个批次记入审计（`bulk.applied`、`bulk.undone`）。
- **标签**：商品新增 `tags`（最多 50 个，每个 64 字符以内，不区分大小写去重），通过 `POST`/`PATCH /v1/products` 设置；只在商品库内使用——不进版本、不发往店铺。`GET /v1/products/tags` 列出标签及数量。
- `GET /v1/products` 新增过滤 `tag`、`missingBarcode=true`（有启用变体缺条码）、`belowReorderPoint=true` 和 `ids`（逗号分隔，最多 200）。
- 待办新增 `reorder`（已到补货点的 SKU；inventory.read）。
- **导入检查差异**：检查商品导入会话时，对已存在的商品记录将要发生的变化：行结果可带 `changes: [{field, from, to}]`（在该商品的第一行）和新状态 `unchanged`；`GET /v1/imports/sessions/{id}/rows?filter=changes` 只列新建和有变化的行；`lastCheck.counts` 新增 `unchanged`。

### 通知与待办（v3.0）

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/inbox` | `{unreadNotifications, todo}`：待办只含调用者能处理的类别（被阻止的商品、冲突、近 7 天失败任务、发货失败的订单、待审订单、库存问题订单、连接测试失败），每项带计数和链接 | 登录 |
| `GET /v1/notifications` | 通知列表（分页信封；`unread`、`kind` 前缀筛选）：任务失败 / 部分失败 / 完成（自己发起的）、新同步冲突；保留 30 天 | 登录 |
| `POST /v1/notifications/read` | 标为已读：`{ids}` 或 `{all: true}` | 登录 |

### 任务与导入导出

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/jobs` | 任务列表（分页信封，按数据范围过滤） | 登录（见第 3 节） |
| `GET /v1/jobs/{id}` | 任务详情 | 同上 |
| `GET /v1/jobs/{id}/logs` | 任务日志 | 同上 |
| `GET /v1/jobs/{id}/file` | 下载任务产出文件 | 创建者或 users.manage |
| `POST /v1/jobs/{id}/cancel` | 取消任务 | 创建者或 sync.operate |
| `POST /v1/jobs/{id}/retry` | 重试任务 | 创建者或 sync.operate |
| `POST /v1/imports` | 导入（multipart，.csv 或 .xlsx 首个工作表，表头需为本系统列名；异步任务；可 dryRun） | 按实体写权限 |
| `POST /v1/exports` | 导出（异步任务；`format` 为 `csv`（API 默认）或 `xlsx`；商品可用 `template=shopify|woocommerce` 导出平台商品 CSV（`currency` 指定价格币种），`filters.collectionId` 按集合筛选，通用格式可用 `columns` 勾选列；`entity=shipments` 导出待发货清单） | 按实体读权限（shipments 需 orders.read） |
| `POST /v1/imports/{jobId}/rollback` | 撤销一次已完成的导入（仅一次；库存按台账冲销、价格恢复、订单取消、新建商品归档；异步任务） | 该实体的写权限 |

#### 文件通道：映射、检查、改错（v2.2）

任意表格（.xlsx / .csv，或从 Excel 复制粘贴）先建**导入会话**：自动定位表头行（跳过标题行）、按表头同义词（含 Shopify 导出列名与常用中文列名）与内容特征猜列映射，可存为命名模板，同表头布局的文件自动套用。条码、SKU、编码一律按文本读取：Excel 已存成数字的编码单元格会给出“前导零可能已丢失”的警告。检查是对映射后的数据跑一次 dryRun，逐行给出新建/更新/跳过/错误，错误尽量定位到列；可在线改单元格后重查；导入可只导“尚未导入的行”（修正后不重复导入已成功的行）。商品导入可带 `price` / `compare_at_price`（按产品库默认币种）。库存导入走台账（默认 `count`）。

| 端点 | 用途 | 权限 |
|---|---|---|
| `POST /v1/imports/sessions` | 上传 .xlsx/.csv 建会话（multipart：`file`、`entity`） | 按实体写权限 |
| `POST /v1/imports/sessions/paste` | 粘贴表格建会话（`entity`、`text`，制表符分隔，含表头行） | 按实体写权限 |
| `GET /v1/imports/sessions/{id}` | 会话：工作表、表头行、列映射（含猜测置信度与示例值）、映射错误、编码警告、最近一次检查计数 | 会话创建者（或 users.manage） |
| `PATCH /v1/imports/sessions/{id}` | 改工作表 / 表头行 / 列映射 / 套用模板 | 同上 |
| `GET /v1/imports/sessions/{id}/rows` | 映射后的行与逐行结果（`filter=all|errors|pending`） | 同上 |
| `PATCH /v1/imports/sessions/{id}/rows` | 在线改单元格（源行、源列坐标） | 同上 |
| `POST /v1/imports/sessions/{id}/check` | 检查全部行（dryRun 任务） | 同上 |
| `POST /v1/imports/sessions/{id}/import` | 导入（`only=all|pending`；商品可带 `mode`） | 同上 |
| `GET /v1/imports/sessions/{id}/errors` | 下载错误行（原列 + 错误原因；xlsx 标红问题单元格；`format=xlsx|csv`） | 同上 |
| `POST /v1/imports/sessions/{id}/template` | 把当前映射存为命名模板（同名覆盖） | 同上 |
| `GET /v1/import-templates` | 模板列表（裸数组；`entity` 过滤） | 登录 |
| `DELETE /v1/import-templates/{id}` | 删除模板 | 按实体写权限 |

#### 订单文件闭环（v2.4）

`entity=orders` 导入订单文件（每行一个订单行，订单号相同的行合为一单；必填 `order_number`、`sku`、`quantity`）：订单落到内置的「Manual / file orders」店铺（平台 `manual`，首次导入时自动建立），与渠道订单走同一路径——占用库存、客户归一、按审单规则审核；同一订单号再次导入会跳过。审核放行后用 `POST /v1/exports`（`entity=shipments`）导出待发货清单，发货后填入运单列，用 `entity=tracking` 导回：手工订单本地记为已发货并扣减库存，Shopify/WooCommerce 订单则把运单回传店铺；未放行的订单不能发货。订单导入与运单导入需要 `orders.fulfill`。CSV 编码自动识别（UTF-8 / UTF-16 / GBK·GB18030），单次最多 10 万行。

### 出站 Webhook 与审计

| 端点 | 用途 | 权限 |
|---|---|---|
| `GET /v1/webhook-topics` | 可订阅事件清单（裸数组） | webhooks.manage |
| `GET /v1/webhook-subscriptions` | 订阅列表（裸数组） | webhooks.manage |
| `POST /v1/webhook-subscriptions` | 建订阅 | webhooks.manage |
| `GET /v1/webhook-subscriptions/{id}` | 订阅详情 | webhooks.manage |
| `PATCH /v1/webhook-subscriptions/{id}` | 改订阅 | webhooks.manage |
| `DELETE /v1/webhook-subscriptions/{id}` | 删订阅 | webhooks.manage |
| `POST /v1/webhook-subscriptions/{id}/rotate-secret` | 轮换签名密钥 | webhooks.manage |
| `POST /v1/webhook-subscriptions/{id}/test` | 发一条测试投递 | webhooks.manage |
| `GET /v1/webhook-subscriptions/{id}/deliveries` | 该订阅的投递记录 | webhooks.manage |
| `GET /v1/webhook-deliveries/{id}` | 单条投递详情 | webhooks.manage |
| `POST /v1/webhook-deliveries/{id}/redeliver` | 重投一条投递 | webhooks.manage |
| `GET /v1/audit-logs` | 审计日志（分页信封） | audit.read |
| `POST /v1/webhooks/channels/{id}` | 渠道订单 Webhook 入站口（平台签名校验） | 公开（验签） |

出站 Webhook 的事件、签名与重试规则见 [webhooks.md](webhooks.md)。

## 9. 变更提示（v1.4.x，老集成方必读）

v1.4.0 起有两处**破坏性变更**（该版本 tag 未产出镜像，实际随 v1.4.1 发布）：

1. **四类列表改分页信封**：`GET /v1/categories`、`/v1/locations`、`/v1/attributes`、`/v1/channels/connections` 的响应从裸数组改为 `{data, page, pageSize, total}`，并接受 `page`/`pageSize`/`sort`。按裸数组解析这四个端点的客户端必须改；其余列表端点口径不变（见第 4 节两族清单）。
2. **文档端点默认需登录**：`GET /v1/openapi.json` 与 `/v1/docs` 匿名访问从 200 改为 401；带会话 Cookie 或 API 令牌照常可读。确实需要公开时，服务端设 `API_DOCS_PUBLIC=true`。

同版本另有几处兼容性改进（不破坏）：OpenAPI 补齐主要资源的响应 schema 与每端点的 `x-required-permissions` 标注、可空字符串字段的类型标注修正（此前误标为 object）；畸形 JSON 请求体改回 400 `invalid_json`；库存数量字段开始接受整数型字符串。
