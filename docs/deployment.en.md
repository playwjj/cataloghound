# Deployment and Releases

> English version. The [Chinese original](deployment.md) is canonical.
> Companion docs: [Proposal](proposal.md), [Architecture and Authorisation](architecture-auth.md), [Features and Implementation Notes](roadmap.md)

## Deployment Shapes

The application ships as a single image (`passport888/cataloghound`): the API, the admin console's static files and the sync worker are all inside. The database is **never baked into the image**; choose one of three shapes:

### Shape 1: One docker compose Command (the Standard Delivery)

Only two files are needed on the server, no source code (every GitHub Release attaches them):

```bash
mkdir cataloghound && cd cataloghound
curl -fsSLo docker-compose.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/playwjj/cataloghound/releases/latest/download/env.example
# Edit .env: change every password, and set SECRET_KEY to the output of openssl rand -base64 48
docker compose up -d
```

Compose starts two services: api (`passport888/cataloghound`, default tag `3`, i.e. the latest 3.x; set `CATALOGHOUND_VERSION` in `.env` to pin an exact version) and MariaDB (the official image). The api starts once the database passes its health check. This is the recommended default path for merchants without an existing database. On first start it creates the tables automatically and creates the administrator from `.env`.

To build the image from local source instead: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

### Domain and HTTPS

Use an HTTPS domain for real use: shops pull product images from `PUBLIC_URL` and receive order webhooks there, and sign-in cookies should only travel over HTTPS.

**Option 1: Caddy automatic HTTPS (recommended, zero certificate configuration)**

1. Point the domain's DNS A/AAAA records at the server and open ports 80 and 443;
2. Download one more file and add one line, `DOMAIN=pim.example.com`, to `.env`:

```bash
curl -fsSLo docker-compose.caddy.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.caddy.yml
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
```

Caddy obtains and renews Let's Encrypt certificates automatically, and HTTP redirects to HTTPS. `PUBLIC_URL`, `COOKIE_SECURE` and `TRUST_PROXY` are already set in that file, and the api no longer exposes port 3000 externally. From then on, pass both `-f` files to `pull`, `up -d`, `logs` and the other commands.

**Option 2: An existing nginx / load balancer**

The application has a single port (3000) serving the console, the API and media files, so proxy the whole site:

```nginx
server {
    listen 443 ssl http2;
    server_name pim.example.com;
    ssl_certificate     /etc/ssl/pim.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/pim.example.com/privkey.pem;

    # Single-file limit for image uploads and CSV imports is 20 MB; nginx allows 1 MB by default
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

Set in `.env` at the same time:

```bash
PUBLIC_URL=https://pim.example.com
COOKIE_SECURE=true
# If nginx is on the same host proxying to 127.0.0.1:3000, the loopback default is fine;
# if nginx is on another machine or in another container, give its address or range, e.g. TRUST_PROXY=10.0.0.5 or uniquelocal
TRUST_PROXY=loopback
```

- `TRUST_PROXY` decides whose reports of the client IP and HTTPS (`X-Forwarded-For` / `X-Forwarded-Proto`) are trusted. Set it wrong and everyone appears to come from the proxy's single IP: **the sign-in failure rate limit then locks everyone out together**, and the audit log cannot record real IPs. `true` is not supported (it would let anyone forge an IP).
- When nginx listens only on the same host, the compose port mapping can be bound to loopback only: set `PORT=127.0.0.1:3000` in `.env`.
- The application sends its own security headers (CSP, HSTS only over HTTPS, `X-Frame-Options` and more); nginx does not need to add them again.

### Backup, Restore and Recovering the Administrator

```bash
# First time: download the two scripts into the compose directory (they are also in the source tree)
mkdir -p scripts && for f in backup.sh restore.sh; do
  curl -fsSLo scripts/$f https://github.com/playwjj/cataloghound/releases/latest/download/$f; done
chmod +x scripts/*.sh

scripts/backup.sh                     # Run in the compose directory: database + media + export files, packed as backups/cataloghound-<timestamp>.tar.gz
scripts/restore.sh backups/cataloghound-<timestamp>.tar.gz   # Restore into the current instance (overwrites existing data — confirm first)
```

Keep `.env` (especially `SECRET_KEY`) stored safely elsewhere: without it, the channel credentials in a backup cannot be decrypted. Running `backup.sh` daily from cron and syncing the file to another machine is recommended.

If the administrator forgets the password or is locked out:

```bash
docker compose exec api node dist/cli.js users                      # List accounts
docker compose exec api node dist/cli.js reset-password admin       # Generate a temporary password (shown once); must be changed at next sign-in
docker compose exec api node dist/cli.js reset-password admin --activate   # Also re-enable a disabled account
docker compose exec api node dist/cli.js unlock admin                # Unlock after too many failed sign-ins (5 failures for the same IP + username within 15 minutes)
```

Rate-limit records live in the database, shared across api instances and surviving restarts; resetting a password also unlocks the account.

### Two-Factor Authentication (Authenticator Apps)

Choose in "System Settings → Security":

- **Off** (default): password-only sign-in. Authenticator setups already made are kept and take effect again when re-enabled.
- **Optional**: each user enables it themselves from the user menu (top right) → "Two-factor authentication" (scan the code with Google Authenticator, Microsoft Authenticator, 1Password, or any time-based 6-digit code app).
- **Required for everyone**: users who have not set it up must complete setup right after signing in, before doing anything else.

No recovery codes are provided. When a phone is lost, an administrator resets it from the "Users" page ("Reset two-factor authentication"), or on the server:

```bash
docker compose exec api node dist/cli.js reset-2fa <username>   # Remove that user's authenticator and sign them out
```

Every user can review which browsers and devices are signed in, and sign out other devices, from the user menu (top right) → "Signed-in devices".

API tokens are not affected by two-factor authentication. Wrong verification codes share the sign-in rate limit with wrong passwords (5 failures for the same IP + username within 15 minutes).

### Shape 2: External MySQL / MariaDB (a Truly Single Container)

If the company already runs MySQL / MariaDB, run only the application container and point `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_NAME` at the existing instance; the compose db service is not started. This is exactly why the tool insists on a standard MySQL-family database: the tool conforms to the company's existing infrastructure, rather than forcing the company to conform to the tool.

### Shape 3: Local Development

After `pnpm install`, run `pnpm dev:api` / `pnpm dev:web`; use a local MariaDB or a standalone db container for the database; see the comments in `.env.example` for the environment variables.

### Upgrading

Upgrading means swapping the image tag and restarting; database migrations run automatically at start-up, with no manual steps:

```bash
scripts/backup.sh                             # Back up first (see "Backup, Restore and Recovering the Administrator" above)
# If CATALOGHOUND_VERSION is pinned in .env, change it to the new version; the default tag 3 follows 3.x
docker compose pull && docker compose up -d
docker compose logs api | grep -i migration   # Shows which migrations this start applied
```

- Migrations only run forwards, each exactly once; existing data (products, inventory, channel connections and credentials) is unchanged
- To roll back: switch back to the old tag and restore the pre-upgrade backup with `scripts/restore.sh`; the old version does not know the tables and fields the new version created
- For major-version upgrades (e.g. 1.x → 2.x), follow that version's release notes
- **An older `docker-compose.yml` defaults to tag `1` and stays on the last 1.x release**: to move to v3, download `docker-compose.yml` again (its default tag is now `3`) or set `CATALOGHOUND_VERSION=3` in `.env`; the migrations run from your version up to the latest
- With Caddy, pass `-f docker-compose.yml -f docker-compose.caddy.yml` to every command; installations on 1.0.x with the default tag must re-download `docker-compose.yml` before upgrading to 1.1 (the default tag changed from `1.0` to `1`), or set `CATALOGHOUND_VERSION=1` in `.env`

### Why the Database Is Not Baked into the Application Image

- **Decoupled lifecycles**: upgrading the application image never touches the data; upgrading the database does not depend on application releases;
- **Backup and restore use standard means**: database volume snapshots or mysqldump, no container gymnastics;
- **Shape 2 becomes possible**: baking it in would close off pointing the tool at a company's existing MySQL.

## Configuration and Data

- All configuration is via environment variables; the authoritative list is `.env.example` in the repository root. Every password variable must be changed before first start.
- `SECRET_KEY` encrypts channel credentials and must never be changed once in use — after a change, stored channel credentials can no longer be decrypted. **Do not keep the sample value from `.env.example`** (it is public): while it is still the sample value, or obviously not random, the start-up log prints a WARN and the dashboard shows a reminder to administrators holding the `settings.manage` permission. To avoid breaking instances already in use, this warns rather than refusing to start; change it before connecting any shop.
- The first administrator is created from `ADMIN_USERNAME` (default `admin`) / `ADMIN_PASSWORD`, only while the database has no users at all. Changing those variables afterwards, or restarting against an existing database volume, never changes any password (the start-up log notes that they were ignored). If the password does not meet the strength rules (≥10 characters, letters and digits, and not the sample value `ChangeMe12345`, the username, or common words such as "password"), the application still starts, logs a WARN, and requires a change at first sign-in. Accounts created or reset by an administrator must also change their password first. **Until the password is changed, that account's sessions can only call `GET /v1/auth/me`, `PUT /v1/auth/password` and `POST /v1/auth/logout`**; every other endpoint returns 403 `password_change_required` (the console and scripts are treated alike). API tokens are separate credentials and are not affected.
- Data that needs backing up: the database (the compose volume `db-data`, or the external instance), the media volume (`media`, in-app path `/data/media`), the import/export files volume (`files`, `/data/files`, optional), and the `.env` file itself. If `SECRET_KEY` is lost or changed, saved channel credentials cannot be decrypted and must be entered again.
- `PUBLIC_URL`: the publicly reachable HTTPS address of this service (e.g. `https://pim.example.com`). Channel sync uses it to generate signed image URLs (shops download images from here) and webhook callback addresses. Sync works without it, but images are not pushed and webhooks are not received (orders are polled at intervals instead).
- Shopify credentials: Shopify apps created from 2026 onwards are made in the Dev Dashboard; enter the Client ID and Client secret when connecting (the server exchanges them for an access token automatically). Older custom apps can still enter an Admin API access token directly. Webhook signatures are verified with the Client secret.
- Files uploaded for import and generated for export are deleted automatically `JOB_FILE_RETENTION_DAYS` days (default 30) after the job ends; job records are kept. Set `0` to keep files forever.
- Background jobs (import, export, sync) run inside the API process by default. To split them out, set `WORKER_ENABLED=false` on the API and run `node dist/worker.js` from the same image (multiple instances are fine). Outbound webhooks are also sent by the worker (see [Outbound Webhooks](webhooks.md)).

## GitHub Actions (Conventions)

The repository uses GitHub Actions for two things; the workflow files live in `.github/workflows/`:

### CI (`ci.yml`)

- Triggers: pushes to `main`, all pull requests;
- Steps: `pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm build` → `pnpm test`; plus a smoke job: build the image and install it the user's way (the release compose + `env.example`) on an empty database with `scripts/smoke-test.sh`, checking first start, sign-in, forced password change, console pages and security headers, and a restart;
- End-to-end tests need a real MariaDB; Actions service containers provide the same MariaDB series as production;
- Red builds are not merged: `main` stays buildable and releasable at all times.

### Release (`release.yml`)

- Trigger: pushing a version tag (`v*`);
- Steps: run the same checks as CI → build the image → smoke test (as above; no push if it fails) → push Docker Hub `passport888/cataloghound` (tag rules below) → create a GitHub Release for the tag, with notes generated from the commit log and then edited by hand; tags containing `-` are marked as pre-releases.
- Prerequisites: `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` configured in the repository's Actions secrets.

## Tags and Versioning

- Versions use Semantic Versioning: `vMAJOR.MINOR.PATCH`, e.g. `v1.2.3`; tags are only placed on `main`, pointing at commits that passed CI.
- Milestones (M1–M5, see [Features and Implementation Notes](roadmap.md)) are a development split, not version numbers; `v1.0.0` corresponds to the whole v1 scope (M1–M5) being complete.
- Pre-releases use a suffix, e.g. `v1.0.0-beta.1`; pre-releases never update `latest`.
- Docker image tags mirror git tags: `v1.2.3` → image `1.2.3` plus the floating tags `1.2` and `1`; `latest` points only at the newest stable release; pre-release images get only the full version tag, never floating tags or `latest`.
- Upgrading: back up first (database + media volume + `.env`), then pull the new image and restart. The API runs any outstanding database migrations automatically at start-up; source deployments can also run `pnpm migrate` separately. Read the release notes before upgrading across a major version.
