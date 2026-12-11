# 部署与发布

> English version: [Deployment and Releases](deployment.en.md)（中文版为准）
> 配套：[总体提案](proposal.md)、[架构与授权设计](architecture-auth.md)、[功能与实现说明](roadmap.md)

## 部署形态

应用只出一个镜像（`passport888/cataloghound`）：API、管理台静态文件、同步 Worker 都在里面。数据库**不进镜像**，三种形态任选：

### 形态一：docker compose 一条命令（标准交付）

服务器上只需要两个文件，不需要源码（每个 GitHub Release 都附带）：

```bash
mkdir cataloghound && cd cataloghound
curl -fsSLo docker-compose.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/playwjj/cataloghound/releases/latest/download/env.example
# 编辑 .env：改掉所有密码，SECRET_KEY 换成 openssl rand -base64 48 的输出
docker compose up -d
```

compose 起两个服务：api（`passport888/cataloghound`，默认 tag `3`，即 3.x 最新版；在 `.env` 设 `CATALOGHOUND_VERSION` 可锁定到具体版本）+ MariaDB（官方镜像），api 等数据库健康检查通过后启动。适合没有现成数据库的商家，这是默认推荐路径。首次启动自动建表并创建 `.env` 里的管理员。

在源码目录里想用本地代码构建镜像：`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`。

### 域名与 HTTPS

正式使用请走 HTTPS 域名：店铺要从 `PUBLIC_URL` 拉商品图片、往它发订单 Webhook，登录 Cookie 也应只走 HTTPS。

**方式一：Caddy 自动 HTTPS（推荐，零配置证书）**

1. 域名的 DNS A/AAAA 记录指向服务器，放行 80、443 端口；
2. 多下载一个文件，并在 `.env` 里加一行 `DOMAIN=pim.example.com`：

```bash
curl -fsSLo docker-compose.caddy.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.caddy.yml
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
```

Caddy 自动申请、续期 Let's Encrypt 证书，HTTP 自动跳转 HTTPS；`PUBLIC_URL`、`COOKIE_SECURE`、`TRUST_PROXY` 已在该文件里设好，api 不再对外暴露 3000 端口。之后的 `pull`、`up -d`、`logs` 等命令都带上这两个 `-f`。

**方式二：已有 nginx / 负载均衡**

应用只有一个端口（3000），管理台、API、媒体文件都从它出，整站反代即可：

```nginx
server {
    listen 443 ssl http2;
    server_name pim.example.com;
    ssl_certificate     /etc/ssl/pim.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/pim.example.com/privkey.pem;

    # 图片上传与 CSV 导入单个文件上限 20 MB；nginx 默认只允许 1 MB
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
}

server {
    listen 80;
    server_name pim.example.com;
    return 301 https://$host$request_uri;
}
```

`.env` 同时设置：

```bash
PUBLIC_URL=https://pim.example.com
COOKIE_SECURE=true
# nginx 在本机、反代 127.0.0.1:3000 时保持默认 loopback 即可；
# nginx 在另一台机器或另一个容器里时，写它的地址或网段，例如 TRUST_PROXY=10.0.0.5 或 uniquelocal
TRUST_PROXY=loopback
```

- `TRUST_PROXY` 决定信任谁报告的客户端 IP 与 HTTPS（`X-Forwarded-For` / `X-Forwarded-Proto`）。设错的后果：所有人看起来来自代理的同一个 IP，**登录失败限流会把所有人一起锁住**，审计日志也记不到真实 IP。不支持 `true`（任何人都能伪造 IP）。
- nginx 只在本机监听时，可把 compose 的端口映射改为只绑本机：`.env` 里 `PORT=127.0.0.1:3000`。
- 应用自带安全响应头（CSP、HSTS 仅在 HTTPS 下发送、`X-Frame-Options` 等），nginx 不必重复添加。

### 备份、恢复与找回管理员

```bash
# 首次：把两个脚本下载到 compose 目录（源码目录里已有）
mkdir -p scripts && for f in backup.sh restore.sh; do
  curl -fsSLo scripts/$f https://github.com/playwjj/cataloghound/releases/latest/download/$f; done
chmod +x scripts/*.sh

scripts/backup.sh                     # 在 compose 目录运行：数据库 + 媒体 + 导出文件，打包成 backups/cataloghound-<时间>.tar.gz
scripts/restore.sh backups/cataloghound-<时间>.tar.gz   # 恢复到当前实例（会覆盖现有数据，先确认）
```

`.env`（尤其 `SECRET_KEY`）请另行妥善保存：没有它，备份里的渠道凭证无法解密。建议用 cron 每天跑一次 `backup.sh` 并把文件同步到另一台机器。

管理员忘记密码或被锁在外面：

```bash
docker compose exec api node dist/cli.js users                      # 列出账号
docker compose exec api node dist/cli.js reset-password admin       # 生成临时密码（只显示一次），下次登录必须修改
docker compose exec api node dist/cli.js reset-password admin --activate   # 账号被停用时同时启用
docker compose exec api node dist/cli.js unlock admin                # 登录失败过多被锁（同一 IP + 用户名 15 分钟内 5 次）时解锁
```

限流记录存在数据库里，多个 api 实例共用、重启后仍然有效；重置密码也会同时解锁。

### 两步验证（身份验证器）

在「系统设置 → 安全」里选择：

- **关闭**（默认）：只用密码登录。已设置过的身份验证器会保留，重新开启后继续生效。
- **可选**：每个用户在右上角用户菜单 →「两步验证」里自行开启（扫码，用 Google Authenticator、Microsoft Authenticator、1Password 等基于时间的 6 位验证码）。
- **强制所有人**：没有设置的用户登录后必须先完成设置，之前不能做任何其他操作。

不提供恢复码。手机丢失时由管理员在「用户」页面点「重置两步验证」，或在服务器上：

```bash
docker compose exec api node dist/cli.js reset-2fa <用户名>   # 移除该用户的身份验证器并让其退出登录
```

每个用户可在右上角用户菜单 →「登录设备」查看账号在哪些浏览器 / 设备登录，并退出其他设备。

API 令牌不受两步验证影响。错误验证码与错误密码共用登录限流（同一 IP + 用户名 15 分钟内 5 次）。

### 形态二：外部 MySQL / MariaDB（真·一个容器）

企业已有 MySQL / MariaDB 时，只运行应用一个容器，把 `DB_HOST`、`DB_PORT`、`DB_USER`、`DB_PASSWORD`、`DB_NAME` 指向现有实例即可，不起 compose 里的 db 服务。选型坚持 MySQL 系标准数据库的意义正在于此：工具服从企业已有基础设施，而不是反过来要求企业迁就工具。

### 形态三：本地开发

`pnpm install` 后 `pnpm dev:api` / `pnpm dev:web`，数据库用本机 MariaDB 或单独起一个 db 容器，环境变量见 `.env.example` 注释。

### 升级

升级 = 换镜像 tag 重启，数据库迁移在启动时自动执行，不需要手工步骤：

```bash
scripts/backup.sh                             # 先备份（见下文「备份、恢复与找回管理员」）
# 如在 .env 锁定了 CATALOGHOUND_VERSION，改成新版本号；用默认 3 则跟随 3.x
docker compose pull && docker compose up -d
docker compose logs api | grep -i migration   # 可看到本次执行了哪些迁移
```

- 迁移只向前执行，每条只跑一次；已有数据（产品、库存、渠道连接与凭证）保持不变
- 回退旧版本：换回旧 tag 后用 `scripts/restore.sh` 恢复升级前的备份；旧版本不认识新版本建的表与字段
- 跨大版本（如 1.x → 2.x）以发布说明为准
- **旧的 `docker-compose.yml` 默认 tag 是 `1`，只会停在 1.x 最后一个版本**：要升到 v3，重新下载 `docker-compose.yml`（默认 tag 现在是 `3`），或在 `.env` 设 `CATALOGHOUND_VERSION=3`；迁移会从当前版本一路执行到最新
- 用了 Caddy 的，命令都带上 `-f docker-compose.yml -f docker-compose.caddy.yml`；1.0.x 用默认 tag 的，升级到 1.1 需先重新下载 `docker-compose.yml`（默认 tag 从 `1.0` 改为了 `1`），或在 `.env` 设 `CATALOGHOUND_VERSION=1`

### 为什么不把数据库打进应用镜像

- **生命周期解耦**：升级应用镜像不碰数据，升级数据库不依赖应用发版；
- **备份恢复走标准手段**：数据库卷快照或 mysqldump，不绕容器；
- **形态二成为可能**：焊死进镜像，就堵死了指向企业已有 MySQL 的路。

## 配置与数据

- 配置全部走环境变量，清单以仓库根目录 `.env.example` 为准；所有密码类变量在首次启动前必须改掉。
- `SECRET_KEY` 用于加密渠道凭证，一旦投入使用不得更换——更换后已存的渠道凭证将无法解密。**不要沿用 `.env.example` 里的示例值**（它是公开的）：仍是示例值或明显不随机时，启动日志会给出 WARN，仪表盘也会对有 `settings.manage` 权限的管理员显示提醒。为不让已经在用的实例启动失败，这里只警告不拒绝；请在连接店铺前换掉。
- 首个管理员由 `ADMIN_USERNAME`（默认 `admin`）/ `ADMIN_PASSWORD` 创建，仅在库中还没有任何用户时生效；之后再改这两个变量、或沿用旧的数据库卷重新启动，都不会改动任何密码（启动日志会说明已忽略）。密码不满足强度规则（≥10 位、含字母和数字，且不是示例值 `ChangeMe12345`、不含用户名或 password 之类的常见词）时照常启动、日志给出 WARN，并要求首次登录后改密。管理员新建或重置密码的账号同样要先改密。**改密前该账号的会话只能调用 `GET /v1/auth/me`、`PUT /v1/auth/password`、`POST /v1/auth/logout`**，其他接口返回 403 `password_change_required`（管理台与脚本一视同仁）；API 令牌是独立凭证，不受影响。
- 需要备份的数据：数据库（compose 卷 `db-data` 或外部实例）、媒体卷（`media`，应用内路径 `/data/media`）、导入导出文件卷（`files`，`/data/files`，可选）、`.env` 文件本身。`SECRET_KEY` 丢失或更换后，已保存的渠道凭证无法解密，需要重新填写。
- `PUBLIC_URL`：本服务对外可访问的 HTTPS 地址（如 `https://pim.example.com`）。渠道同步用它生成带签名的图片 URL（店铺从这里下载图片）和 Webhook 回调地址；不设置也能同步，但不推图片、不收 Webhook（订单按间隔轮询）。
- Shopify 凭证：2026 年起新建的 Shopify 应用在 Dev Dashboard 创建，连接时填 Client ID 与 Client secret（服务端自动换取 access token）；旧的自定义应用仍可直接填 Admin API access token。Webhook 签名使用 Client secret 校验。
- 导入上传和导出生成的文件在任务结束 `JOB_FILE_RETENTION_DAYS` 天（默认 30）后自动删除，任务记录保留；设为 `0` 则永久保留。
- 后台任务（导入、导出、同步）默认在 API 进程内执行；如需拆分，给 API 设 `WORKER_ENABLED=false`，再用同一镜像运行 `node dist/worker.js`（可多个实例）；出站 Webhook 也由 worker 发送（见 [出站 Webhook](webhooks.md)）。

## GitHub Actions（约定）

仓库用 GitHub Actions 做两件事，workflow 文件在 `.github/workflows/`：

### CI（`ci.yml`）

- 触发：push 到 `main`、所有 Pull Request；
- 步骤：`pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm build` → `pnpm test`；另有冒烟任务：构建镜像，用 `scripts/smoke-test.sh` 按用户的方式（发布用 compose + `env.example`）在空库上安装，检查首次启动、登录、强制改密、管理台页面与安全响应头、重启；
- 端到端测试需要真实 MariaDB，用 Actions 的 service container 起与生产同版本系的 MariaDB；
- 红灯不合并：`main` 保持随时可构建、可发布。

### 发布（`release.yml`）

- 触发：推送版本 tag（`v*`）；
- 步骤：先跑一遍与 CI 同等的检查 → 构建镜像 → 冒烟测试（同上，不通过则不推送）→ 推送 Docker Hub `passport888/cataloghound`（tag 规则见下）→ 以该 tag 创建 GitHub Release，发布说明由提交记录生成后人工修订；tag 含 `-` 的标记为预发布（pre-release）。
- 前置：仓库 Actions secrets 里配置 `DOCKERHUB_USERNAME`、`DOCKERHUB_TOKEN`。

## Tag 与版本规范

- 版本号用语义化版本（SemVer）：`vMAJOR.MINOR.PATCH`，如 `v1.2.3`；tag 只打在 `main` 上、指向已通过 CI 的提交。
- 里程碑（M1–M5，见 [功能与实现说明](roadmap.md)）是开发拆分，不等于版本号；`v1.0.0` 对应 v1 范围（M1–M5）全部完成。
- 预发布用后缀，如 `v1.0.0-beta.1`；预发布不更新 `latest`。
- Docker 镜像 tag 与 git tag 对应：`v1.2.3` → 镜像 `1.2.3` 与浮动 tag `1.2`、`1`；`latest` 只指向最新稳定版；预发布镜像只打完整版本 tag，不打浮动 tag 与 `latest`。
- 升级：先备份（数据库 + 媒体卷 + `.env`），再拉新镜像重启。API 启动时自动执行尚未执行的数据库迁移，无需手动操作；源码部署也可用 `pnpm migrate` 单独执行迁移。跨大版本（MAJOR）升级前先看该版本的 Release 说明。
