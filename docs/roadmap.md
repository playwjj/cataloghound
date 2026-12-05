# 功能与实现说明

> 配套：[总体提案](proposal.md)、[数据模型](data-model.md)、[架构与授权设计](architecture-auth.md)

本文档按模块记录已发布版本实现的功能与关键语义（v1 的五个部分与 1.1 的部署与安全均已发布），供查阅实现口径时对照。

## 平台骨架 + 产品库本体

- 工程：pnpm monorepo（`apps/api` NestJS + Kysely + MariaDB，`apps/web` Vue 3 + Element Plus），docker-compose 一条命令部署
- 平台：登录（失败限流、会话滑动过期）、管理员管理、RBAC（预置 5 个岗位模板 + 自定义角色）、API 令牌（哈希存储、只显示一次、权限不超过创建者、可吊销）、只追加审计日志（字段级前后值）、系统设置（显示时区等）
- 核心层：类目树（物化路径、移动防环、软删除）、属性定义（7 种类型 + 校验规则）、类目属性模板（子类目继承、就近覆盖）、产品（按模板校验属性值、乐观锁 `lockVersion`）、规格与变体（SKU 全库唯一、不可改、永不复用）、媒体库（按内容去重）、草稿 → 发布快照（必填项缺失不能发布）、完整度评分、全文检索（FULLTEXT + LIKE 兜底中文）、批量编辑
- API：`/v1` 前缀、OpenAPI 文档 `/v1/docs`、统一分页/排序/错误格式
- 测试：`apps/api/test` 端到端测试（真实 MariaDB）

## 交易层基础

- 仓库（Location）：编码、地址、分配优先级；仍有库存（任一状态非零）的仓库不能归档
- 库存：InventoryItem 与 SKU 一一对应（建变体时自动创建，升级时为已有变体补建）；InventoryLevel 按 Shopify 状态模型记 available / on_hand / committed / incoming / unavailable，恒有 `on_hand = available + committed + unavailable`
- 库存只能通过 11 个业务动作变化：receive（入库，可冲减在途）、incoming（在途）、adjust（更正）、count（盘点）、commit（订单占用）、release（释放）、ship（发货）、hold / unhold（冻结 / 解冻）、discard（报废）、transfer（调拨）。`POST /v1/inventory/movements` 一次可提交多行，全部成功或全部不生效
- 并发安全：涉及的库存行按固定顺序加行锁（`SELECT … FOR UPDATE`），死锁自动重试；超卖只在显式 `allowOversell` 时允许；可售量只有盘点（以实物为准）才可能变负
- 流水只追加（`inventory_movements` + `inventory_ledger`）；`GET /v1/inventory/verify` 用流水复算全部库存并核对不变量
- 价格：SKU × 币种的售价与划线价，金额用十进制字符串（不经浮点）；单个变体整体替换、按 SKU 批量更新（全部成功或全部不生效）；`price_list` 列为价目表预留
- 幂等键：所有已登录的写请求都支持 `Idempotency-Key`，按调用方（会话用户 / API 令牌）隔离，保留 24 小时；同键同内容重放原响应（`Idempotent-Replayed: true`），同键不同内容返回 422。库存变动另在流水表上加唯一约束，即使幂等记录丢失也不会重复入账
- 权限：新增 `inventory.read` / `inventory.write` / `inventory.locations` / `pricing.write` 与预置角色「仓储」；升级时新权限会自动补给对应的预置角色，管理员对预置角色的手动删减不会被恢复
- 管理台：库存（分仓明细、最近变动、按流水核对）、库存流水、仓库；产品变体页显示价格与可售量，可编辑价格

**设计取舍**：价格和库存属于交易层，实时生效，不走产品的草稿/发布流程，也不进发布快照；每次变更都记审计。

## 同步引擎 + 导入导出

- 任务队列：任务存在数据库里（`jobs` / `job_logs`），worker 用 `SELECT … FOR UPDATE SKIP LOCKED` 领取，可多进程并行；心跳 + 5 分钟超时自动回收；失败按指数退避重试（10s、40s、160s…，上限 1 小时），输入错误类失败不重试；运行中的任务可取消（在下一个进度点停止），失败 / 已取消的可手动重试
- 默认 worker 跑在 API 进程里（`WORKER_ENABLED`、`WORKER_CONCURRENCY`）；也可以设 `WORKER_ENABLED=false` 后单独运行 `node dist/worker.js`
- CSV 导入导出（UTF-8 带 BOM，防公式注入）：
  - 产品：每个变体一行，按 `product_code` 归组，每个产品一个事务（要么整组成功，要么不生效）；`option:<名称>`、`attr:<编码>` 列；空单元格不改原值；只改草稿；模式 upsert / create_only / update_only；试运行（执行后回滚，只出报告）
  - 库存：`sku, location_code, quantity, action`，默认动作为盘点；每行带幂等键，任务重跑不会重复入账
  - 价格：`sku, currency, amount, compare_at_amount`；先整体校验，坏行逐行报告，好行照常写入
  - 导出文件可原样再导入（无变化）；报告给出 CSV 行号；上限 20 MB / 5 万行
- 渠道：适配器接口 + 能力声明 + 连接向导字段与接入指引；内置 Shopify（Admin GraphQL `2026-10`）与 WooCommerce（REST v3）的连接测试
- 渠道连接：凭证 AES-256-GCM 加密（密钥由 `SECRET_KEY` 派生），API 只返回掩码；更新时未填写的密钥保持不变；可限定可操作的用户；归档会清除凭证；全部操作记审计（审计中不含密钥）
- ChannelMapping（每个连接内，内部 ID 与外部 ID 一一对应）、ChannelExtension（平台专属数据）——供 M4 适配器使用
- Metafield：产品 / 变体 / 类目上的命名空间扩展字段，8 种类型，实时生效，记审计
- 权限：新增 `channels.manage`；查看连接需要 `channels.manage` 或 `sync.operate`
- 管理台：导入 / 导出、任务（实时进度、日志、下载、取消、重试）、渠道（连接向导、测试、启停、归档）、产品页「元字段」标签

## Shopify + WooCommerce 同步

- 变更源（transactional outbox）：发布 / 归档 / 恢复产品、库存变动、价格与元字段变化，和业务数据在同一事务里写入 `change_events`；调度器每 5 秒按连接读取（游标 CAS 领取，多实例安全），合并成同步任务，开启「自动推送」的连接才会入队；30 天后清理
- 每个连接一把同步锁：同一连接的同步任务串行执行，锁被占用时任务延后重排（不消耗重试次数），15 分钟未释放视为失效
- 产品推送（只推已发布快照）：Shopify 用 `productSet`，WooCommerce 用 simple / variable + variations 批量接口；价格取连接设置的币种（缺价则不推，报错说明）；图片以带签名、有时效的公开 URL 提供（需要 `PUBLIC_URL`），内容不变不重传；首次推送先按 SKU 在店铺里找已有商品并关联，不会重复建；店铺端商品被删则重建；删除的变体解除映射
- 字段级规则（三方比较：上次同步值 / 产品库 / 店铺）：只有产品库改了 → 推送；只有店铺改了 → 产品库为准覆盖并记日志；两边都改且不同 → 不覆盖、进入冲突队列。冲突由 `sync.operate` 裁决：「用产品库」下次推送覆盖店铺；「用店铺」把值写回产品库（文案进草稿，价格 / 条码即时生效），在产品库再次修改前保持店铺值；裁决记审计
- 关联已有店铺：按 SKU 关联已有商品并以店铺当前值作为同步基线；可选把未匹配的店铺商品导入为产品库草稿（含价格）
- 库存回传：按「产品库仓位 → 店铺地点」映射推送可售量；推送前先拉订单，避免把已售出的库存再卖一次；Shopify 用 `inventorySetQuantities` 的 compare-and-set，店铺库存被别处改过时以产品库为准重试并记日志
- 订单拉回：Shopify GraphQL / WooCommerce REST 按更新时间增量拉取；订单行按 SKU 匹配变体，自动占用（commit）、发货（ship）、取消或减量时释放（release），重复拉取不重复入账；未知 SKU 与库存异常会标记在订单上；客户信息权限不足时自动退化为不含个人信息
- Webhook：`POST /v1/webhooks/channels/:id`，校验 Shopify / WooCommerce 签名后触发一次订单拉取；没有 Webhook 时按设定间隔轮询
- Shopify 认证：支持 Dev Dashboard 应用的 client credentials（2026 起新建应用的方式，token 自动换取与缓存）与旧的 Admin API access token
- 权限：新增 `orders.read`（预置给仓储、同步操作员、只读）
- 管理台：渠道详情（同步设置、仓位映射、立即执行、注册 Webhook、最近任务）、同步冲突、订单列表与详情、产品页「渠道」标签、菜单冲突角标

## 订单聚合 + 对外集成

- 客户（对标 Shopify Customer）：拉回订单时按「渠道客户 ID → 邮箱（不区分大小写）→ 无邮箱时按电话」合并为同一客户，保留每个店铺里的客户 ID；已有客户只补空字段，标签取并集，地址簿去重（最多 20 条）；升级时从已有订单回填
- 客户列表 / 详情（订单、累计消费按币种、地址簿、来源店铺），标签与备注可编辑并记审计；新增权限 `customers.read`、`customers.write`
- 订单：统一查看多店铺订单，可按客户、发货状态、异常筛选；没有 `customers.read` 时详情不返回客户联系方式
- 发货回传（`orders.fulfill`，预置给仓储与同步操作员）：在订单详情选择数量、物流公司与单号，产品库后台任务写回店铺（Shopify 走 fulfillment order；WooCommerce 只能整单完成并附带物流备注）；只有店铺确认后才扣减库存；店铺拒绝时标记失败不重试；店铺里录入的发货记录同步展示
- 出站 Webhook（`webhooks.manage`）：产品发布 / 归档 / 恢复、库存变动、价格变动、订单新建 / 更新、客户新建 / 更新；HMAC-SHA256 签名，失败按 1 分钟 → 10 小时退避，共 8 次；连续 10 次最终失败自动停用；投递记录保留 30 天，可查看、重发、测试、轮换密钥。详见 [出站 Webhook](webhooks.md)
- 仪表盘：近 14 天订单与金额、待发货、异常订单、客户数、库存概览、店铺健康（最后拉单、冲突、失败任务）、Webhook 健康；各块按权限显示

## 部署与安全

- 域名与 HTTPS：Caddy 叠加配置自动签证书（`docker-compose.caddy.yml`），nginx 反代示例，`TRUST_PROXY` 识别真实客户端 IP
- 发布前用真实镜像跑冒烟测试；镜像增加 `1` 这样的主版本标签，默认 compose 跟随 1.x
- 运维：`backup.sh` / `restore.sh`，命令行 `users`、`reset-password`、`reset-2fa`
- 安全响应头（CSP、HSTS 仅 HTTPS 时、X-Frame-Options 等），上传文件以沙箱方式返回
- 两步验证（身份验证器 TOTP）：设置中可选关闭 / 可选 / 强制所有人；不提供恢复码，丢失手机由管理员或命令行重置
- 产品描述富文本编辑器（含 HTML 模式，无法保留的内容自动用 HTML 打开）；管理台按需加载组件，首屏更小

## 已知限制

- Shopify 与 WooCommerce 均已完成真实店铺联调（商品推送 / 拉取、改价、库存、订单拉取、冲突裁决、发货回传均实测通过）
- WooCommerce 图片推送缺陷（联调实测）：签名媒体 URL 路径无文件扩展名，WordPress 按扩展名判型拒收，开启图片推送时带图商品整体推送失败；修复方向是签名 URL 带上原文件名 / 扩展名
- 从店铺导入的商品本地库存为 0，而库存推送按产品库权威值覆盖店铺：导入后直接跑库存推送会把店铺真实库存清零（联调实测）；导入时应带入店侧库存量，或对从未对账过的映射项跳过库存推送并告警
- 从店铺导入未匹配商品时暂不带图片与分类。已定补齐口径：图片下载进产品库媒体库（不只存店铺 CDN 链接），主图与变体图关联一并带入，重拉按哈希去重；分类按 Shopify 官方分类法类目优先、product type 兜底，映射到产品库分类树，collections 属于陈列分组、不作分类
- 发货回传只支持发货；退款、取消、改地址仍需在店铺后台操作
- 出站 Webhook 会访问管理员填写的地址（包括内网地址，便于对接内部系统）；如需限制出站访问，请在网络层配置
- 连接测试会访问管理员填写的店铺地址（仅 `channels.manage` 可触发）；如需限制出站访问，请在网络层配置
