# 出站 Webhook

CatalogHound 在产品、库存、订单、客户发生变化时，向你配置的地址发送 HTTP POST，通知 ERP、仓储、营销等其他系统。管理入口：管理台「Webhook」（需要 `webhooks.manage` 权限）。

> 这里说的是**出站** Webhook。店铺发给 CatalogHound 的入站 Webhook（`POST /v1/webhooks/channels/:id`）只用来触发订单拉取，见渠道设置。

## 事件

| 事件 | 触发时机 | `data` 内容 |
| --- | --- | --- |
| `product.published` | 产品发布新版本 | 产品 ID、编码、状态、已发布版本号与发布快照 |
| `product.archived` | 产品归档 | 同上 |
| `product.restored` | 产品从归档恢复 | 同上 |
| `inventory.changed` | 库存账本变动（入库、调整、占用、发货等） | 涉及 SKU 在各仓位的现有 / 占用 / 在途 / 可售 |
| `price.changed` | 变体价格变化 | 变体及其各币种价格 |
| `order.created` | 首次从店铺拉回订单 | 订单详情（明细、发货记录、客户摘要） |
| `order.updated` | 订单在店铺被更新、发货、取消，或库存异常状态变化 | 同上 |
| `customer.created` | 新客户（首次出现的邮箱 / 电话） | 客户详情（来源店铺、地址簿、累计消费） |
| `customer.updated` | 客户信息被补全或在产品库编辑标签 / 备注 | 同上 |

`data` 是事件**送出时**的最新状态，不是变化前后的差异；同一对象短时间内多次变化，可能收到几次内容相同的通知。按 `id` 去重、以最新内容为准即可。

## 请求格式

```http
POST /your/endpoint HTTP/1.1
Content-Type: application/json
User-Agent: CatalogHound-Webhooks/1
X-CatalogHound-Topic: order.created
X-CatalogHound-Delivery: 01JF...（投递 ID，重试时不变）
X-CatalogHound-Timestamp: 1764835200
X-CatalogHound-Signature: t=1764835200,v1=5f2c...

{"id":"evt_1234","topic":"order.created","createdAt":"2026-12-04T05:59:00.000Z","data":{...}}
```

- `id`：事件 ID，同一事件发给多个订阅时相同，可用来去重
- 「发送测试」会发一条 `topic` 为 `ping` 的请求，`data` 中不含业务数据

## 校验签名

签名为 `HMAC-SHA256(密钥, "<时间戳>.<原始请求体>")` 的十六进制值。密钥形如 `whsec_...`，只在创建和轮换时显示一次。务必用**原始请求体**计算（不要先解析再序列化），并拒绝时间戳过旧的请求以防重放：

```js
import crypto from 'node:crypto';

function verify(rawBody, header, secret) {
  const [, ts, v1] = /t=(\d+),v1=([0-9a-f]+)/.exec(header ?? '') ?? [];
  if (!ts) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return v1.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected))
    && Math.abs(Date.now() / 1000 - Number(ts)) < 300;
}
```

轮换密钥后旧密钥立即失效，请先在接收端同时接受新旧两个密钥，再轮换。

## 成功、重试与停用

- 返回任意 `2xx` 视为成功；其他状态码、超时（10 秒）、连接失败都算失败。**不跟随重定向**（3xx 视为失败）
- 失败后按 1 分钟、5 分钟、15 分钟、1 小时、3 小时、6 小时、10 小时重试，共 8 次（约 21 小时）
- 一个订阅连续 10 次投递最终失败会自动停用，并在管理台显示原因；修复接收端后重新启用即可（不会补发停用期间的事件）
- 投递记录（请求体、响应状态、前 1 KB 响应内容、耗时）保留 30 天，可在管理台查看并手动重发
- 接收端请尽快返回 `2xx`，把耗时处理放到自己的队列里

## 安全提示

- Webhook 请求由 CatalogHound 服务器发出，可以访问内网地址（方便对接内部系统）。如需限制出站访问，请在网络层配置
- 公网地址请使用 HTTPS
- 订单与客户事件包含买家个人信息，只发给可信的接收端

## API

所有接口都需要 `webhooks.manage`：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/webhook-topics` | 可订阅的事件 |
| GET / POST | `/v1/webhook-subscriptions` | 列表 / 创建（响应里含一次性的 `secret`） |
| GET / PATCH / DELETE | `/v1/webhook-subscriptions/:id` | 查看 / 修改名称、地址、事件、启停 / 删除 |
| POST | `/v1/webhook-subscriptions/:id/rotate-secret` | 轮换密钥 |
| POST | `/v1/webhook-subscriptions/:id/test` | 立即发送 `ping` 并返回结果 |
| GET | `/v1/webhook-subscriptions/:id/deliveries` | 投递记录 |
| GET | `/v1/webhook-deliveries/:id` | 单条投递（含请求体与响应） |
| POST | `/v1/webhook-deliveries/:id/redeliver` | 重发 |
