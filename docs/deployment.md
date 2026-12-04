# 部署与发布

> 配套：[总体提案](proposal.md)、[架构与授权设计](architecture-auth.md)、[实施路线](roadmap.md)

## 部署形态

应用只出一个镜像（`passport888/cataloghound`）：API、管理台静态文件、同步 Worker 都在里面。数据库**不进镜像**，三种形态任选：

### 形态一：docker compose 一条命令（标准交付）

```bash
cp .env.example .env   # 改掉其中所有密码与 SECRET_KEY
docker compose up -d
```

compose 起两个服务：api + MariaDB（官方镜像），api 等数据库健康检查通过后启动。适合没有现成数据库的商家，这是默认推荐路径。

### 形态二：外部 MySQL / MariaDB（真·一个容器）

企业已有 MySQL / MariaDB 时，只运行应用一个容器，把 `DB_HOST`、`DB_PORT`、`DB_USER`、`DB_PASSWORD`、`DB_NAME` 指向现有实例即可，不起 compose 里的 db 服务。选型坚持 MySQL 系标准数据库的意义正在于此：工具服从企业已有基础设施，而不是反过来要求企业迁就工具。

### 形态三：本地开发

`pnpm install` 后 `pnpm dev:api` / `pnpm dev:web`，数据库用本机 MariaDB 或单独起一个 db 容器，环境变量见 `.env.example` 注释。

### 为什么不把数据库打进应用镜像

- **生命周期解耦**：升级应用镜像不碰数据，升级数据库不依赖应用发版；
- **备份恢复走标准手段**：数据库卷快照或 mysqldump，不绕容器；
- **形态二成为可能**：焊死进镜像，就堵死了指向企业已有 MySQL 的路。

## 配置与数据

- 配置全部走环境变量，清单以仓库根目录 `.env.example` 为准；所有密码类变量在首次启动前必须改掉。
- `SECRET_KEY` 用于加密渠道凭证，一旦投入使用不得更换——更换后已存的渠道凭证将无法解密。
- 需要备份的数据：数据库（compose 卷 `db-data` 或外部实例）、媒体卷（`media`，应用内路径 `/data/media`）、导入导出文件卷（`files`，`/data/files`，可选）、`.env` 文件本身。`SECRET_KEY` 丢失或更换后，已保存的渠道凭证无法解密，需要重新填写。
- `PUBLIC_URL`：本服务对外可访问的 HTTPS 地址（如 `https://pim.example.com`）。渠道同步用它生成带签名的图片 URL（店铺从这里下载图片）和 Webhook 回调地址；不设置也能同步，但不推图片、不收 Webhook（订单按间隔轮询）。
- Shopify 凭证：2026 年起新建的 Shopify 应用在 Dev Dashboard 创建，连接时填 Client ID 与 Client secret（服务端自动换取 access token）；旧的自定义应用仍可直接填 Admin API access token。Webhook 签名使用 Client secret 校验。
- 后台任务（导入、导出、同步）默认在 API 进程内执行；如需拆分，给 API 设 `WORKER_ENABLED=false`，再用同一镜像运行 `node dist/worker.js`（可多个实例）；出站 Webhook 也由 worker 发送（见 [出站 Webhook](webhooks.md)）。

## GitHub Actions（约定）

仓库用 GitHub Actions 做两件事，workflow 文件在 `.github/workflows/`：

### CI（`ci.yml`）

- 触发：push 到 `main`、所有 Pull Request；
- 步骤：`pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm build` → `pnpm test`；
- 端到端测试需要真实 MariaDB，用 Actions 的 service container 起与生产同版本系的 MariaDB；
- 红灯不合并：`main` 保持随时可构建、可发布。

### 发布（`release.yml`）

- 触发：推送版本 tag（`v*`）；
- 步骤：先跑一遍与 CI 同等的检查 → 构建镜像 → 推送 Docker Hub `passport888/cataloghound`（tag 规则见下）→ 以该 tag 创建 GitHub Release，发布说明由提交记录生成后人工修订；tag 含 `-` 的标记为预发布（pre-release）。
- 前置：仓库 Actions secrets 里配置 `DOCKERHUB_USERNAME`、`DOCKERHUB_TOKEN`。

## Tag 与版本规范

- 版本号用语义化版本（SemVer）：`vMAJOR.MINOR.PATCH`，如 `v1.2.3`；tag 只打在 `main` 上、指向已通过 CI 的提交。
- 里程碑（M1–M5，见 [实施路线](roadmap.md)）是开发拆分，不等于版本号；`v1.0.0` 对应 v1 范围（M1–M5）全部完成。
- 预发布用后缀，如 `v1.0.0-beta.1`；预发布不更新 `latest`。
- Docker 镜像 tag 与 git tag 对应：`v1.2.3` → 镜像 `1.2.3` 与浮动 tag `1.2`；`latest` 只指向最新稳定版；预发布镜像只打完整版本 tag，不打浮动 tag 与 `latest`。
- 升级：先备份（数据库 + 媒体卷 + `.env`），再拉新镜像重启。API 启动时自动执行尚未执行的数据库迁移，无需手动操作；源码部署也可用 `pnpm migrate` 单独执行迁移。跨大版本（MAJOR）升级前先看该版本的 Release 说明。
