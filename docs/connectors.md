# 渠道连接器开发指南（协议 v1）

> 适用 CatalogHound v2.7 起。英文版：[connectors.en.md](connectors.en.md)。
> 状态：**v1 已冻结**（v2.7.3 起）——参考连接器（WooCommerce）已在真实店铺按验收清单跑通。v1 内只做向后兼容的增补（新增可选字段、新增操作或能力）；不兼容的改动只进 v2（`/chp/v2`，主版本号随 `describe.protocol` 变化），v1 继续保留。

CatalogHound 内置 Shopify、WooCommerce、文件通道与手工店。其他平台（Amazon、eBay、自建商城……）不再逐个内置，而是通过**连接器**接入：一个独立进程，按本协议把某个店铺的平台操作提供给 CatalogHound。谁需要某个渠道，谁按协议开发、单独验收，不堵主线。

## 分工

| CatalogHound（核心） | 连接器 |
|---|---|
| 同步引擎：推什么、何时推、三方比较与冲突队列、集合接管与同步模式、库存与订单入账、每连接同步锁、任务队列与重试 | 只做平台操作：读写商品、库存、订单、发货、集合 |
| 决定调用时机与顺序；同一连接永不并发调用 | 无状态或只存少量自身状态；不自行同步、不缓存业务数据 |

## 传输

- `GET {endpoint}/chp/v1/describe` → 连接器自述（协议版本、平台、能力、可比较字段、集合能力）；
- `POST {endpoint}/chp/v1/{operation}`，请求与响应均为 JSON。
- 请求头：`Authorization: Bearer <连接器密钥>`（连接上填写的密钥，与连接器配置一致）、`CatalogHound-Protocol: 1`、`CatalogHound-Connection: <连接 id>`；写操作另带 `Idempotency-Key`：每次调用一个新键，该调用的重试沿用同一键。连接器收到已处理过的键时应**回放首次结果**而不再写平台（至少保留 24 小时）；内容相同但键不同的是新的写入（例如覆盖渠道侧改动），必须真正执行。临时失败（429 / 5xx）与鉴权失败不回放。`serveConnector` 已内置此行为。
- 主版本不同（`describe.protocol` 的主版本 ≠ 1）时 CatalogHound 拒绝该连接器。

### 能力（capabilities）

`product.push`、`product.pull`、`inventory.push`、`order.pull`、`fulfillment.push`、`collection.sync`——只声明真正实现了的；CatalogHound 只调用已声明能力对应的操作。`comparableFields` 列出平台原样保存并能读回的字段（`title`、`descriptionHtml`、`vendor`、`productType`、`price`、`compareAtPrice`、`barcode`），只有这些参与三方比较。

### 操作

数据形状与内置适配器相同（`apps/api/src/channels/model.ts`、`collections-model.ts`）。

| 操作 | 请求 | 响应 |
|---|---|---|
| `test` | `{}` | `{ ok, message, details? }` |
| `locations.list` | `{}` | `[{ id, name }]` |
| `products.get` | `{ externalId }` | 商品或 `null` |
| `products.findBySku` | `{ skus }` | 含这些 SKU 的商品 |
| `products.list` | `{ cursor }` | `{ products, next }` |
| `products.upsert`（写） | `{ product, externalId }` | `{ externalId, variants: [{ sku, externalId, inventoryItemExternalId }] }` |
| `inventory.set`（写） | `{ items, idempotencyKey }` | 每项 `{ ok: true }`、`{ ok: false, stale: true, current }`（比较后设置失败）或 `{ ok: false, stale: false, message }` |
| `inventory.get` | `{ items }` | 每项数量或 `null` |
| `orders.pull` | `{ since, page }` | `{ orders, next }`（按更新时间升序） |
| `orders.get` | `{ externalId }` | 订单或 `null` |
| `orders.fulfill`（写） | `{ orderExternalId, request }` | `{ externalId }` |
| `collections.list` / `get` / `members` | 见集合模型 | |
| `collections.create` / `update` / `addMembers` / `removeMembers` / `reorder` / `delete`（写） | 见集合模型 | `{}` 或 `{ externalId }` |

### 错误

非 2xx 响应体为 `{ "error": { "code", "message" } }`：

| 状态 | 含义 | CatalogHound 的处理 |
|---|---|---|
| 401 / 403 | 密钥或平台凭证有误 | 任务失败，不重试 |
| 404 | 对象不存在 | get 类操作视为 `null` |
| 409 / 422 | 平台拒绝这一项 | 记在该项上，任务继续 |
| 429 / 5xx | 暂时性 | 指数退避重试 |

### 事件（连接器 → CatalogHound）

连接器不推业务数据，只能**报告变化**：用持有 `sync.operate` 的 API 令牌调用 `POST /v1/channels/connections/{id}/events`，`{"type":"orders.changed"}`，CatalogHound 随后拉取。

## 合规三条（硬性要求）

1. **产品库为准**：连接器如实读写，不自行合并或改写；单边改动覆盖并记日志、两边都改进冲突队列由核心完成——连接器不得绕过（例如不得在平台侧自行“修正”核心推送的值）。
2. **未接管不读不写**：渠道侧对象（尤其集合）未经商家在 CatalogHound 显式接管，连接器不得读取更不得写入；只响应核心的调用，不自行扫描、同步或缓存。
3. **同步模式三态可计算**：`describe.collections` 如实声明平台能求值的规则字段与算符、是否保存排序、描述格式，使每个集合 × 渠道的落地形态（规则同步 / 物化同步 / 不同步附原因）在核心可计算、可展示。

## 验收清单（与内置渠道同一标准，真店实测）

- [ ] `describe` 正确，错误密钥返回 401；
- [ ] 商品：首推建品、改价后推送、渠道单边改动被覆盖并记日志、两边改动进冲突；
- [ ] 库存：按地点推送、比较后设置的冲突重试；
- [ ] 订单：拉取（含取消、部分发货）、发货回传后渠道状态一致；
- [ ] 集合（若声明）：物化 / 规则两种落地、接管零冲突、未接管对象未被读写；
- [ ] 同一幂等键重放写请求返回首次结果、不再写平台；新键的相同内容照常写入；
- [ ] 5xx / 429 时任务重试后成功，401 时任务直接失败。

## 参考连接器：WooCommerce

随 CatalogHound 镜像发布，可作为模板：

```bash
CONNECTOR_SECRET=<至少 16 位随机串> \
WOO_SITE_URL=https://shop.example.com WOO_CONSUMER_KEY=ck_… WOO_CONSUMER_SECRET=cs_… \
CONNECTOR_PORT=8790 node dist/connectors/woocommerce.js
```

用镜像运行：`docker run -e CONNECTOR_SECRET=… -e WOO_SITE_URL=… -e WOO_CONSUMER_KEY=… -e WOO_CONSUMER_SECRET=… -p 8790:8790 --entrypoint node passport888/cataloghound dist/connectors/woocommerce.js`（状态文件默认写在镜像的可写卷 `/data/connector/`，需持久化时挂卷 `/data`；也可用 `CONNECTOR_STATE_FILE` 指定。连接器启动时检查状态文件可写，不可写即退出并提示）。

在 CatalogHound 新建连接，平台选「Connector」，填连接器地址与同一密钥，测试连接后即可像内置渠道一样使用。新订单即时拉取（可选）：给连接器配置 `CATALOGHOUND_URL`、`CATALOGHOUND_TOKEN`（`sync.operate`）、`CATALOGHOUND_CONNECTION_ID` 与 `WOO_WEBHOOK_SECRET`，并把 WooCommerce「订单更新」webhook 指向 `{连接器}/woo-webhook`。

开发新连接器：实现一个 `ChannelClient`（与内置适配器同一接口），调用 `serveConnector({ client, describe, secret, port })`（`apps/api/src/channels/connector-server.ts`）即可；也可以用任何语言按上文协议实现。
