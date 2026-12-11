# 渠道连接器开发指南（协议 v1）

> 适用 CatalogHound v2.7 起。英文版：[connectors.en.md](connectors.en.md)。
> 状态：**v1 已冻结**（v2.7.3 起）——参考连接器（WooCommerce）已在真实店铺按验收清单跑通。v1 内只做向后兼容的增补（新增可选字段、新增操作或能力）；不兼容的改动只进 v2（`/chp/v2`，主版本号随 `describe.protocol` 变化），v1 继续保留。

CatalogHound 内置 Shopify、WooCommerce、文件通道与手工店。其他平台（Amazon、eBay、自建商城……）不再逐个内置，而是通过**连接器**接入：一个独立进程，按本协议把某个店铺的平台操作提供给 CatalogHound。谁需要某个渠道，谁按协议开发、单独验收，不堵主线。

## 先用大白话讲一遍

把核心想成总部，连接器是派驻到某个平台的办事员。总部管账、管规则、管什么时候同步；办事员只负责跑腿：把总部的标准指令翻译成平台的话去执行，再把结果如实带回来。办事员不记账、不拍板、不自己出门。

实际跑起来是这样：

1. 商家在 CatalogHound 里新建连接，填上连接器的地址和密钥。核心先调 `describe` 问三件事：你是谁（平台）、你会干什么（能力）、哪些字段你存得住又读得回（可比较字段）。
2. 推商品前，核心先用 `products.findBySku` 问「这几个 SKU 你那儿有吗」——有就更新、没有才新建，避免重复建品。
3. 推库存时，核心会附上「我以为现在是 X」（下文的 `changeFrom`），让连接器落笔前先核对；数对不上就退回来重新算，不盲写覆盖。
4. 平台来了新订单，连接器不能自己把订单塞给核心，只能通过 events 敲一下门说「有变化」，核心随后自己来拉。
5. 凡是写操作都带一个一次性的 `Idempotency-Key`：网络超时重试时，连接器认出这个键，直接把上次的结果再回一遍，不会把平台写第二遍。

看懂这五步，下面的字段表就只是细节了。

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

`product.push`、`product.pull`、`inventory.push`、`order.pull`、`fulfillment.push`、`collection.sync`、`product.translations`（v1.1）——只声明真正实现了的；CatalogHound 只调用已声明能力对应的操作。`comparableFields` 列出平台原样保存并能读回的字段（`title`、`descriptionHtml`、`vendor`、`productType`、`price`、`compareAtPrice`、`barcode`），只有这些参与三方比较。

### 操作

数据形状与内置适配器相同（`apps/api/src/channels/model.ts`、`collections-model.ts`）；常用形状已抄录在下文《数据形状》一节，不必先去翻源码，更细的字段以源码为准。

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
| `collections.list` / `get` / `members` | 见《数据形状》的集合一节 | |
| `collections.create` / `update` / `addMembers` / `removeMembers` / `reorder` / `delete`（写） | 见《数据形状》的集合一节 | `{}` 或 `{ externalId }` |
| `translations.locales`（v1.1） | `{}` | `[{ locale, primary, published }]`；平台无法列出语言时返回 `null` |
| `translations.get`（v1.1） | `{ externalId, locales }` | `{ <语言>: { title?, descriptionHtml?, seoTitle?, seoDescription? } }`——只返回平台上有的值 |
| `translations.set`（v1.1，写） | `{ externalId, content: { <语言>: { <字段>: 值 \| null } } }` | `{ problems: [{ locale, message }] }`；`null` = 删除该翻译 |

分页说明：`products.list`、`orders.pull`、`collections.list` 的 `cursor` / `page` 格式由连接器自己定义，核心不解读、原样回传；响应里的 `next` 为 `null` 表示没有下一页了。

### 协议 1.1：翻译（CatalogHound 3.1）

向后兼容的新增；1.0 的连接器无需改动照常工作。能保存多语言内容的连接器声明 `product.translations` 并实现三个 `translations.*` 操作。可翻译字段为 `title`、`descriptionHtml`、`seoTitle`、`seoDescription`；语言用 BCP 47 代码。核心：

- 在 `products.upsert` 成功后调用 `translations.set`，只发店铺的非主语言（来自 `translations.locales`；它返回 `null` 时发送全部内容语言，并把各语言的 `problems` 报告给商家）；
- 只发主值已填的字段；以前发过、现在为空的字段发 `null`；
- 翻译问题绝不让产品失败：请放在 `problems` 中返回而不是报错，并继续处理其他语言；
- 只在商家拉取翻译时调用 `translations.get`；只返回平台上有的内容（平台知道某翻译已过时的话就跳过）。

## 数据形状

约定：金额一律是十进制字符串（如 `"14.25"`，不要发数字）；重量是克；时间是 ISO 8601 字符串。字段标「可选」的不出现和给 `null` 不完全等价时，会在该字段处注明。

### describe（连接器自述）

| 字段 | 含义 |
|---|---|
| `protocol` | `"1"` 或 `"1.1"`（主版本 1；CatalogHound 3.1 起自身回答 `"1.1"`） |
| `platform` / `displayName` | 平台标识 / 展示名 |
| `capabilities` | 能力数组（见上文） |
| `comparableFields` | 平台能原样保存并读回的字段数组，只有这些参与三方比较 |
| `collections.ruleFields` | 平台能自己求值的集合规则字段 → 算符，如 `{"vendor": ["equals"]}`；求不了的字段不要列，核心会自动改走物化 |
| `collections.singleLocationRuleFields` | 只在店铺只有一个库存地点时才等价的规则字段 |
| `collections.pricesInStoreCurrency` | 规则里的价格是否按店铺币种比较（是的话，规则价格要求与库内币种一致） |
| `collections.memberOrder` | 能否设置手动集合的成员顺序 |
| `collections.sortOrder` | 平台是否保存集合排序（不保存则排序既不下发也不比较） |
| `collections.descriptionFormat` | `html` = 描述原样发送；`text` = 纯文本（发送前去标签，如 WooCommerce） |

### 商品（核心 → 连接器，`products.upsert` 的 `product`）

| 字段 | 含义 |
|---|---|
| `title` | 商品名 |
| `descriptionHtml` | 描述（HTML） |
| `vendor` / `productType` | 品牌 / 平台分类，都可能为空串 |
| `status` | `active` / `draft` / `archived` |
| `options` | 选项轴，如 `[{"name": "Size", "values": ["S", "M"]}]`；无选项时为空数组 |
| `variants` | 变体数组（见下） |
| `images` | 可选；**不出现 = 不要动平台上的图片** |
| `seo` | 可选（v1.1）主语言的 `{ title, description }`，仅当产品库有 SEO 标题或描述时发送；不出现 = 不要动平台上的 SEO 字段 |
| `metafields` | 可选，平台元字段 `[{namespace, key, type, value}]` |

变体（`variants` 每项）：

| 字段 | 含义 |
|---|---|
| `internalId` | 核心的变体 id；平台不用管它，返回结果时靠它对号 |
| `externalId` | 平台的变体 id；已关联时有值，新品为 `null` |
| `sku` | 变体 SKU |
| `optionValues` | 如 `{"Size": "M"}`；无选项时为空对象 |
| `price` / `compareAtPrice` | 售价 / 划线价（金额字符串）；无价为 `null` |
| `barcode` | 条码，无为 `null` |
| `weightGrams` | 重量（克），无为 `null` |
| `position` | 顺序，从 1 起 |

`products.upsert` 的响应：`{ externalId, variants: [{ sku, externalId, inventoryItemExternalId }] }`——把平台给每个变体的 id 报回来，核心靠它建立映射，下次就是更新而不是新建。

### 商品（连接器 → 核心，`products.get` / `findBySku` / `list` 返回）

形状与上表基本相同，另外：整个商品多一个 `externalId`（平台商品 id）；每个变体多 `inventoryItemExternalId`（平台的库存项 id，库存操作靠它寻址；平台没有独立库存项概念时，就给变体自己的 id）和可选的 `stock: [{ locationExternalId, quantity }]`（能读到各地点库存时给出，核心在导入 / 关联时拿它给库存播种）。

原则：**平台读不回的字段照实给空或 `null`，不要编**。核心只拿 `comparableFields` 里声明过的字段做三方比较；没声明的字段写错了不会进冲突队列，只会污染导入的数据。

### 库存（`inventory.set` 的 `items` 每项）

| 字段 | 含义 |
|---|---|
| `inventoryItemExternalId` / `variantExternalId` / `productExternalId` | 平台侧的库存项 / 变体 / 商品 id（寻址用；平台靠哪个定位就用哪个，如 WooCommerce 靠变体） |
| `locationExternalId` | 地点 id（`locations.list` 返回过的） |
| `quantity` | 要设置成的可用数量 |
| `changeFrom` | 核心以为平台现在有的数量；`null` = 不核对、直接写 |

`changeFrom` 是「比较后设置」的关键，单独说清：核心推库存前刚读过平台，知道「刚才还是 10」，就把 10 放进 `changeFrom`，意思是「你落笔前先看一眼，还是 10 才写」。连接器要做的：

- 当前值正好等于 `changeFrom` → 写入，返回 `{ ok: true }`；
- 不等于（比如刚在店里卖出一件）→ **不要写**，返回 `{ ok: false, stale: true, current: <当前值> }`；核心会拿新值重新计算后再推，不需要连接器自己合并；
- 其他失败（平台报错、参数不对）→ 返回 `{ ok: false, stale: false, message: "<原因>" }`。

`inventory.get` 按同样的寻址字段返回每项当前可用数量，读不到给 `null`。

### 订单（`orders.pull` / `orders.get` 返回，每单）

| 字段 | 含义 |
|---|---|
| `externalId` / `name` | 平台订单 id / 平台订单号 |
| `placedAt` / `updatedAt` | 下单 / 最后更新时间；`pull` 按 `updatedAt` 升序，`since` 是核心给的上次进度 |
| `currency` | 币种 |
| `financialStatus` | 付款状态，用平台的原词（如 `paid`、`pending`、`refunded`） |
| `fulfillmentStatus` | `unfulfilled` / `partially_fulfilled` / `fulfilled` |
| `cancelledAt` | 取消时间；没取消为 `null` |
| `reservesStock` | 这单是否占用库存（如 WooCommerce 的待付款订单不占） |
| `subtotalPrice` / `totalDiscounts` / `totalTax` / `totalPrice` | 金额字符串 |
| `email` / `customerName` / `shippingAddress` / `billingAddress` | 买家联系信息与地址（有的给，没有给 `null`） |
| `lines` | 订单行（见下） |

订单行：`{ externalId, sku, variantExternalId, title, quantity, currentQuantity, fulfilledQuantity, price, totalDiscount }`。`currentQuantity` 是退款 / 删行之后的现存量（没发生过就是 `quantity`），核心靠它算还要发多少。

### 发货（`orders.fulfill` 的 `request`）

`{ lines: [{ lineExternalId, quantity }], tracking: { company, number, url } | null, notifyCustomer, complete }`。

`complete` 表示「这次把这单剩余要发的全发完了」。平台只能整单完成的（如 WooCommerce 没有部分发货状态）：`complete` 为 `false` 时**明确报错拒绝**，不要自己先攒着——核心会把拒绝原因展示给商家，等凑齐整单再发。

### 集合

`collections.create` 的请求是 `{ collection, productExternalIds }`，`update` 是 `{ externalId, collection }`，`addMembers` / `removeMembers` / `reorder` 是 `{ externalId, productExternalIds }`。`collection` 的形状：

| 字段 | 含义 |
|---|---|
| `title` / `descriptionHtml` | 名称 / 描述 |
| `sortMode` | `manual` / `alpha_asc` / `alpha_desc` / `price_asc` / `price_desc` / `created_desc` |
| `rules` | 成员来源，三种取值见下 |
| `image` | 可选；不出现 = 不动平台图片，`null` = 删掉 |

`rules` 是集合的核心概念，三种取值：

- **对象** `{ matchMode: "all" | "any", rules: [{ field, operator, value }] }`：成员由平台自己按规则算（规则同步）；
- **`null`**：成员由核心给名单（物化）——`create` 时名单在 `productExternalIds` 里，之后用 `addMembers` / `removeMembers` 增删；
- **不出现**（仅 `update`）：别动平台现有的成员来源。

`collections.get` / `list` 返回的平台集合：`{ externalId, title, descriptionHtml, handle, sortMode, ruleBased, rules, untranslatable, productsCount }`。平台的排序方式本地表示不了时，`sortMode` 给 `"unsupported:<平台原值>"`；平台条件翻译回本地规则有困难的，翻译不了的放进 `untranslatable` 并说明，`rules` 给能翻译的部分或 `null`。`collections.members` 返回平台商品 id 数组，按集合内顺序。

## 完整示例

以下示例脱敏自参考连接器在真实店铺的流量，可直接当模板改。

`GET /chp/v1/describe` 的响应（WooCommerce 连接器）：

```json
{
  "protocol": "1",
  "platform": "woocommerce",
  "displayName": "WooCommerce",
  "capabilities": ["product.push", "product.pull", "inventory.push", "order.pull", "fulfillment.push", "collection.sync"],
  "comparableFields": ["title", "descriptionHtml", "price", "compareAtPrice", "barcode"],
  "collections": {
    "ruleFields": {},
    "singleLocationRuleFields": [],
    "pricesInStoreCurrency": true,
    "memberOrder": false,
    "sortOrder": false,
    "descriptionFormat": "text"
  }
}
```

`products.upsert` 请求（新建一个商品；更新时顶层多带 `externalId`）：

```json
{
  "product": {
    "title": "Connector Test Product",
    "descriptionHtml": "",
    "vendor": "",
    "productType": "",
    "status": "active",
    "options": [],
    "variants": [
      { "internalId": "01J…VAR1", "sku": "TEE-001", "optionValues": {}, "price": "14.25", "compareAtPrice": null, "barcode": null, "weightGrams": null, "position": 1 }
    ],
    "metafields": []
  },
  "externalId": null
}
```

响应：

```json
{ "externalId": "1001", "variants": [{ "sku": "TEE-001", "externalId": "1002", "inventoryItemExternalId": "1003" }] }
```

`inventory.set` 请求（把某变体在某地点的库存设为 12，前提是它现在还是 10）与两种响应：

```json
{
  "items": [
    { "inventoryItemExternalId": "1003", "variantExternalId": "1002", "productExternalId": "1001", "locationExternalId": "default", "quantity": 12, "changeFrom": 10 }
  ],
  "idempotencyKey": "9f2c…"
}
```

```json
[{ "ok": true }]
```

```json
[{ "ok": false, "stale": true, "current": 7 }]
```

第二种响应表示：平台现在是 7、不是 10，这一项没写；核心随后会按 7 重新计算再推。

`orders.fulfill` 请求（整单发完，带运单号）：

```json
{
  "orderExternalId": "2001",
  "request": {
    "lines": [{ "lineExternalId": "3001", "quantity": 2 }],
    "tracking": { "company": null, "number": "SF123456", "url": null },
    "notifyCustomer": false,
    "complete": true
  }
}
```

响应 `{ "externalId": "4001" }`（平台没有发货单 id 的给 `{ "externalId": null }`）。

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
