# 实施路线（v1 拆分里程碑）

> 配套：[总体提案](proposal.md)、[数据模型](data-model.md)、[架构与授权设计](architecture-auth.md)

v1 范围较大，按依赖顺序拆成 5 个里程碑，每个都可独立运行、可测试。

## M1 平台骨架 + 产品库本体 ✅ 已完成

- 工程：pnpm monorepo（`apps/api` NestJS + Kysely + MariaDB，`apps/web` Vue 3 + Element Plus），docker-compose 一条命令部署
- 平台：登录（失败限流、会话滑动过期）、管理员管理、RBAC（预置 5 个岗位模板 + 自定义角色）、API 令牌（哈希存储、只显示一次、权限不超过创建者、可吊销）、只追加审计日志（字段级前后值）、系统设置（显示时区等）
- 核心层：类目树（物化路径、移动防环、软删除）、属性定义（7 种类型 + 校验规则）、类目属性模板（子类目继承、就近覆盖）、产品（按模板校验属性值、乐观锁 `lockVersion`）、规格与变体（SKU 全库唯一、不可改、永不复用）、媒体库（按内容去重）、草稿 → 发布快照（必填项缺失不能发布）、完整度评分、全文检索（FULLTEXT + LIKE 兜底中文）、批量编辑
- API：`/v1` 前缀、OpenAPI 文档 `/v1/docs`、统一分页/排序/错误格式
- 测试：`apps/api/test` 端到端测试（真实 MariaDB）

## M2 交易层基础 ✅ 已完成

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

## M3 同步引擎 + 导入导出 ✅ 已完成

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

## M4 Shopify + WooCommerce

- 商品推送（只推已发布快照）、订单拉回、库存回传
- 字段级权威规则、冲突待裁决队列（`sync.operate` 权限裁决，记审计）
- Shopify Webhook 事件驱动 + 轮询兜底

## M5 订单聚合 + 对外集成

- Order / Customer（对标 Shopify），多渠道订单统一查看、状态回传
- 出站 Webhook（签名、重试）：产品发布、库存变动、订单到达
- 仪表盘基础版

## 已知待办

- 描述字段目前是 HTML 文本框，富文本编辑器待接入
- 媒体文件经鉴权访问；渠道推送需要的公开/签名 URL 在 M4 处理
- 登录限流为单进程内存实现；多实例部署时需换共享存储
- 幂等键对 multipart 上传只比对表单字段，不比对文件内容
- 连接测试会访问管理员填写的店铺地址（仅 `channels.manage` 可触发）；如需限制出站访问，请在网络层配置
