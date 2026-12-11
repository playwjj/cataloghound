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

**v1（M1–M5）与 v2 均已完成**，当前版本见 [Releases](https://github.com/playwjj/cataloghound/releases)。功能与实现口径见 [功能与实现说明](docs/roadmap.md)。

- **v1**：平台骨架（登录、管理员、角色权限、API 令牌、审计日志、系统设置）+ 产品库本体（类目树、属性模板、产品/变体、媒体、草稿/发布版本、完整度、全文检索、批量编辑）+ 交易层基础（多仓库存账本、价格、幂等键）+ 后台任务与 CSV 导入导出、渠道连接（凭证加密）、外部 ID 映射、元字段 + Shopify / WooCommerce 同步（推送已发布产品与库存、拉回订单，两边都改过的字段进入冲突队列）+ 跨店铺合并客户、发货回传、带签名的出站 Webhook（[说明](docs/webhooks.md)）与仪表盘。
- **v2**：集合（多渠道落地：规则同步 / 物化同步 / 不同步附原因；渠道侧集合可接管）、订单审单、文件通道（映射模板、平台格式导入导出、导入回滚）、分仓与发货批次、赠品规则、采购（供应商、采购单、分批到货），以及**渠道连接器协议 v1**——其他平台不再逐个内置，改为按协议开发独立连接器接入（见下文结构图与 [连接器开发指南](docs/connectors.md)）。

## 功能一览

- **产品库**：类目树与类目属性模板、产品与变体、媒体库、草稿/发布两段版本、完整度检查、全文检索、批量编辑、多语言内容（按语言维护名称、描述和 SEO）
- **库存与价格**：多仓账本（在库 / 可用 / 占用 / 在途四态，只追加、余额可重演）、多币种价格与划线价、盘点与调整、全部写操作支持幂等键
- **订单与履约**：多渠道订单聚合、审单规则与人工队列、分仓建议与发货批次、赠品规则、发货回传渠道、运单号文件回填与导入回滚
- **采购**：供应商、采购单（下单记在途、分批到货转在库、取消释放未到部分）
- **渠道同步**：内置 Shopify、WooCommerce、文件通道、手工店；集合的接管共存与三态同步模式；字段级三方比较与冲突队列
- **渠道连接器**：协议 v1（HTTP + 共享密钥），连接器只做平台操作、同步引擎留在核心；随镜像附带 WooCommerce 参考连接器
- **数据质量**：按店铺设置就绪规则（阻止或警告），每次推送前检查；数据健康扫描（重复条码、零价格、无类目、未用素材、过期草稿），确认后清理
- **管理台**：通知与待办收件箱、Cmd/Ctrl+K 命令面板、新手引导清单、告诉你去哪修的错误提示
- **平台能力**：四层授权（20 个权限点、预置角色）、作用域 API 令牌、凭证加密存储、只追加审计日志、两步验证、出站 Webhook（签名）

## 结构

```mermaid
flowchart TB
    WEB["管理台（Vue SPA）"]
    EXT["外部系统 / 集成方"]
    API["REST API /v1 + OpenAPI"]
    PIM["产品库<br/>类目 · 属性模板 · 产品 · 版本"]
    INV["库存账本 · 价格 · 采购"]
    ORD["订单 · 审单 · 发货 · 赠品"]
    SYNC["同步引擎<br/>三方比较 · 冲突队列 · 集合接管"]
    DB[("MariaDB")]
    BI["内置渠道<br/>Shopify · WooCommerce · 文件 · 手工店"]
    CONN["渠道连接器（独立进程）"]
    PLAT["电商平台<br/>Shopify / WooCommerce / Amazon / eBay / 自建商城 …"]

    WEB --> API
    EXT --> API
    API --> PIM
    API --> INV
    API --> ORD
    PIM --> SYNC
    INV --> SYNC
    ORD --> SYNC
    PIM --> DB
    INV --> DB
    ORD --> DB
    SYNC --> DB
    SYNC --> BI
    SYNC --> CONN
    BI --> PLAT
    CONN --> PLAT
```

核心是单镜像（API + 管理台 + 同步引擎 + 后台任务），渠道分两类：内置渠道与核心同进程；连接器是独立进程，按协议接入，核心不感知平台细节。

### 渠道连接器

```mermaid
flowchart LR
    subgraph core["CatalogHound 核心"]
        ENG["同步引擎<br/>决定推什么、何时推<br/>冲突处理 · 库存与订单入账"]
    end
    subgraph conn["连接器进程（独立部署）"]
        DESC["describe<br/>自述能力 · 可比较字段<br/>集合规则可求值范围"]
        OPS["平台操作<br/>商品 · 库存 · 订单 · 发货 · 集合"]
    end
    PLAT["平台原生 API"]

    ENG -->|"① describe / test：协商能力"| DESC
    ENG -->|"② 操作调用（Bearer 密钥 + 幂等键）"| OPS
    OPS --> PLAT
    OPS -.->|"③ events：只报告变化<br/>核心随后自行拉取"| ENG
```

连接器只做平台操作，不自行同步、不缓存业务数据；未经商家在核心中显式接管的渠道侧对象，连接器不读不写。开发新连接器见 [渠道连接器开发指南](docs/connectors.md)。

设计文档：

- [总体提案](docs/proposal.md)
- [数据模型](docs/data-model.md)
- [架构与授权设计](docs/architecture-auth.md)
- [部署与发布](docs/deployment.md)
- [API 接入指南](docs/api.md)
- [渠道连接器开发指南](docs/connectors.md)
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
TEST_DB_PORT=3306 TEST_DB_PASSWORD=<redacted> pnpm test   # 端到端测试，会清空 cataloghound_test 库
```

测试需要真实的 MariaDB/MySQL（`TEST_DB_HOST`、`TEST_DB_PORT`、`TEST_DB_USER` 默认 `cataloghound`、`TEST_DB_PASSWORD`、`TEST_DB_NAME` 默认 `cataloghound_test`，库名必须含 `test`）。账号有建库权限时会自动建库；否则先用 root 建一次：`CREATE DATABASE cataloghound_test; GRANT ALL ON cataloghound_test.* TO 'cataloghound'@'%';`

## 技术口径

- 后端：Node.js + TypeScript（NestJS；API 优先，REST + OpenAPI，路径带 /v1）
- 数据库：MySQL / MariaDB
- 前端：Vue 3 + TypeScript SPA 管理台（产品、库存、订单、采购、渠道与系统管理）
- 部署：docker-compose（API + MariaDB）；参考连接器随同一镜像发布、独立进程运行

## 路线

- **v1**：产品库本体（类目 / 属性模板 / 媒体 / 版本）、库存账本、Shopify + WooCommerce 同步、订单聚合、对外 API 与 Webhook ✅
- **v2**：集合与接管、订单审单、文件通道、分仓发货与赠品、采购、渠道连接器协议 v1 ✅
- **v3.0**：数据质量与渠道就绪、通知与待办、命令面板、白话错误提示 ✅
- **v3.1**：多语言内容（按语言维护名称、描述和 SEO；Shopify 翻译；连接器协议 1.1）、自动保存与键盘优先的编辑、列表列/密度记忆与内联改价/改状态 ✅
- **v3.2**：带预览的表格批量编辑与批次记录、重试、撤销；保存视图；同步健康面板；补货提醒与采购单草稿；导入差异预览；手机端适配 ✅
- **之后**：新平台（Amazon、eBay 等）以独立连接器按需开发、单独验收，不进核心版本火车；核心只演进产品库本体与同步引擎

## License

[MIT](LICENSE) © 2026 playwjj
