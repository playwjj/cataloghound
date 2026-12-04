# 实施路线（v1 拆分里程碑）

> 配套：[总体提案](proposal.md)、[数据模型](data-model.md)、[架构与授权设计](architecture-auth.md)

v1 范围较大，按依赖顺序拆成 5 个里程碑，每个都可独立运行、可测试。

## M1 平台骨架 + 产品库本体 ✅ 已完成

- 工程：pnpm monorepo（`apps/api` NestJS + Kysely + MariaDB，`apps/web` Vue 3 + Element Plus），docker-compose 一条命令部署
- 平台：登录（失败限流、会话滑动过期）、管理员管理、RBAC（预置 5 个岗位模板 + 自定义角色）、API 令牌（哈希存储、只显示一次、权限不超过创建者、可吊销）、只追加审计日志（字段级前后值）、系统设置（显示时区等）
- 核心层：类目树（物化路径、移动防环、软删除）、属性定义（7 种类型 + 校验规则）、类目属性模板（子类目继承、就近覆盖）、产品（按模板校验属性值、乐观锁 `lockVersion`）、规格与变体（SKU 全库唯一、不可改、永不复用）、媒体库（按内容去重）、草稿 → 发布快照（必填项缺失不能发布）、完整度评分、全文检索（FULLTEXT + LIKE 兜底中文）、批量编辑
- API：`/v1` 前缀、OpenAPI 文档 `/v1/docs`、统一分页/排序/错误格式
- 测试：`apps/api/test` 端到端测试（真实 MariaDB）

## M2 交易层基础

- Location（仓库）、InventoryItem、InventoryLevel 状态模型（available / on_hand / committed / incoming / unavailable）
- InventoryLedger 只追加流水；可用量只能经业务动作变化；多仓汇总
- 价格（SKU 售价、划线价、币种）
- 写操作幂等键（`Idempotency-Key`）

## M3 同步引擎 + 导入导出

- 任务队列（Job：进度、日志、失败原因、重试），管理台实时可见
- 适配器接口 + 能力声明；渠道连接与凭证 AES-256-GCM 加密（使用 `SECRET_KEY`）
- ChannelMapping（外部 ID 映射）、ChannelExtension、Metafield
- CSV 导入导出（产品 / 变体 / 库存）

## M4 Shopify + WooCommerce

- 商品推送（只推已发布快照）、订单拉回、库存回传
- 字段级权威规则、冲突待裁决队列（`sync.operate` 权限裁决，记审计）
- Shopify Webhook 事件驱动 + 轮询兜底

## M5 订单聚合 + 对外集成

- Order / Customer（对标 Shopify），多渠道订单统一查看、状态回传
- 出站 Webhook（签名、重试）：产品发布、库存变动、订单到达
- 仪表盘基础版

## 已知待办（M1 遗留）

- 描述字段目前是 HTML 文本框，富文本编辑器待接入
- 媒体文件经鉴权访问；渠道推送需要的公开/签名 URL 在 M4 处理
- 登录限流为单进程内存实现；多实例部署时需换共享存储
