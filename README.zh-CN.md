<p align="center">
  <img src="logo.png" alt="CatalogHound logo" width="160">
</p>

[English](README.md) | 简体中文

# CatalogHound

**One standard product library for the whole company — open-source and self-hosted.**

CatalogHound 是一个开源、自托管的企业核心产品库（PIM / 产品主数据）：把企业分散在各系统、各平台的产品资料，收拢成一份统一、标准的主数据，再通过标准 API 与渠道同步，供官网、电商平台、内部系统共同使用。

## 为什么做它

- **统一**：全企业一份产品库、一个 SKU 编码体系，所有系统同源取数，消灭同一产品各存一份、互相对不上的局面。
- **标准**：类目属性模板 + 录入校验 + 完整度检查，数据进库即合规，不靠事后治理。
- **高效**：批量编辑、导入导出、全文检索、API 供数，改一次、处处生效。

电商平台同步（Shopify、WooCommerce 等）是它的应用层，不是中心：产品库的形状由企业自己定，平台只是下游消费者之一。这与主流电商 ERP 的根本区别在于——它们的产品模块是为刊登和订单服务的附属品，本工具的产品库是本体。

## 当前状态

**v1（M1–M5）已完成**：平台骨架（登录、管理员、角色权限、API 令牌、审计日志、系统设置）+ 产品库本体（类目树、属性模板、产品/变体、媒体、草稿/发布版本、完整度、全文检索、批量编辑）+ 交易层基础（多仓库存账本、价格、幂等键）+ 后台任务与 CSV 导入导出、渠道连接（凭证加密）、外部 ID 映射、元字段 + Shopify / WooCommerce 同步（推送已发布产品与库存、拉回订单，两边都改过的字段进入冲突队列）。M5 完成 v1：跨店铺合并客户、发货回传、带签名的出站 Webhook（[说明](docs/webhooks.md)）与仪表盘。当前版本见 [Releases](https://github.com/playwjj/cataloghound/releases)。功能与实现口径见 [功能与实现说明](docs/roadmap.md)。

设计文档：

- [总体提案](docs/proposal.md)
- [数据模型](docs/data-model.md)
- [架构与授权设计](docs/architecture-auth.md)
- [部署与发布](docs/deployment.md)
- [API 接入指南](docs/api.md)
- [功能与实现说明](docs/roadmap.md)

## 快速开始

直接运行已发布的镜像（`passport888/cataloghound`）+ MariaDB，不需要源码：

```bash
mkdir cataloghound && cd cataloghound
curl -fsSLo docker-compose.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/playwjj/cataloghound/releases/latest/download/env.example
# 编辑 .env：改掉所有密码，SECRET_KEY 换成 openssl rand -base64 48 的输出
docker compose up -d
```

打开 http://localhost:3000 ，用 `.env` 中的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登录。API 文档：http://localhost:3000/v1/docs

绑定自己的域名并自动 HTTPS（Caddy）、nginx 反代、备份恢复、找回管理员密码、两步验证：见 [部署与发布](docs/deployment.md)。

升级：`docker compose pull && docker compose up -d`，启动时自动执行数据库迁移；升级前先备份（见 [部署与发布](docs/deployment.md)）。在源码目录里想自己构建镜像：`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`。

## 本地开发

```bash
pnpm install
# 准备一个 MariaDB/MySQL，并按 .env.example 设置 DB_* 等环境变量
pnpm dev:api           # API: http://localhost:3000
pnpm dev:web           # 管理台: http://localhost:5173（/v1 代理到 API）
TEST_DB_PORT=3306 TEST_DB_PASSWORD=... pnpm test   # 端到端测试，会清空 cataloghound_test 库
```

测试需要真实的 MariaDB/MySQL（`TEST_DB_HOST`、`TEST_DB_PORT`、`TEST_DB_USER` 默认 `cataloghound`、`TEST_DB_PASSWORD`、`TEST_DB_NAME` 默认 `cataloghound_test`，库名必须含 `test`）。账号有建库权限时会自动建库；否则先用 root 建一次：`CREATE DATABASE cataloghound_test; GRANT ALL ON cataloghound_test.* TO 'cataloghound'@'%';`

## 技术口径

- 后端：Node.js + TypeScript（NestJS；API 优先，REST + OpenAPI，路径带 /v1）
- 数据库：MySQL / MariaDB
- 前端：Vue 3 + TypeScript SPA 管理台（登录、管理员管理、角色权限、审计日志）
- 部署：docker-compose（API + MariaDB）

## 路线

- **v1**：产品库本体（类目 / 属性模板 / 媒体 / 版本）、库存账本、Shopify + WooCommerce 同步、订单聚合、对外 API 与 Webhook
- **v2**：Amazon / eBay 适配、采购、订单审单履约（待定）

## License

[MIT](LICENSE) © 2026 playwjj
