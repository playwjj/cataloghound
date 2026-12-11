<p align="center">
  <img src="https://raw.githubusercontent.com/playwjj/cataloghound/main/logo.png" alt="CatalogHound" width="140">
</p>

# CatalogHound

**One standard product library for the whole company — open-source and self-hosted.**

CatalogHound is an open-source, self-hosted core product library (PIM / product master data). It brings product data scattered across systems and platforms into one unified, standardised master record, and serves it to your website, e-commerce channels and internal systems through a standard API and channel sync.

## Quick start (published image)

Two files and one command:

```bash
mkdir cataloghound && cd cataloghound
curl -fsSLo docker-compose.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/playwjj/cataloghound/releases/latest/download/env.example
# edit .env: change every password, and set SECRET_KEY to the output of: openssl rand -base64 48
docker compose up -d
```

A trimmed version of the downloaded `docker-compose.yml` (the full one also passes optional settings such as `PUBLIC_URL`); all secrets come from `.env` next to it:

```yaml
services:
  db:
    image: mariadb:11.4
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: cataloghound
      MARIADB_USER: cataloghound
      MARIADB_PASSWORD: ${DB_PASSWORD:?set DB_PASSWORD in .env}
      MARIADB_ROOT_PASSWORD: ${DB_ROOT_PASSWORD:?set DB_ROOT_PASSWORD in .env}
    volumes:
      - db-data:/var/lib/mysql
    healthcheck:
      test: [CMD, healthcheck.sh, --connect, --innodb_initialized]
      interval: 5s
      timeout: 5s
      retries: 20

  api:
    image: passport888/cataloghound:${CATALOGHOUND_VERSION:-3}
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      DB_HOST: db
      DB_PORT: 3306
      DB_USER: cataloghound
      DB_PASSWORD: ${DB_PASSWORD}
      DB_NAME: cataloghound
      SECRET_KEY: ${SECRET_KEY:?set SECRET_KEY in .env}
      ADMIN_USERNAME: ${ADMIN_USERNAME:-admin}
      ADMIN_PASSWORD: ${ADMIN_PASSWORD:?set ADMIN_PASSWORD in .env}
    ports:
      - "3000:3000"
    volumes:
      - media:/data/media
      - files:/data/files

volumes:
  db-data:
  media:
  files:
```

Open http://localhost:3000 and sign in as `admin` (or your `ADMIN_USERNAME`) with the `ADMIN_PASSWORD` from `.env`.

> `ADMIN_USERNAME` / `ADMIN_PASSWORD` only create the first super admin, on an empty database. Changing them later, or starting again on an existing database volume, does not change any password (the log says so). A weak password (under 10 characters, no digits, the username, a common word, or the example `ChangeMe12345`) still works for the first sign-in, and must then be changed.

> Change every secret before the first start. `SECRET_KEY` encrypts the channel credentials stored in the database — use a long random value (for example `openssl rand -base64 48`) and do not change it afterwards, or stored credentials can no longer be decrypted.

Own domain with automatic HTTPS: also download `docker-compose.caddy.yml` from the release, set `DOMAIN=` in `.env`, and run `docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d`. Behind nginx: set `PUBLIC_URL`, `COOKIE_SECURE=true` and `TRUST_PROXY` (see the deployment guide).

Upgrade: `docker compose pull && docker compose up -d`; database migrations run on start (back up first). To build from a source checkout instead: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`. See the deployment guide linked below.

## What you get

- **Product library core** — category tree, attribute templates with inheritance, products and variants, media library, draft → publish snapshots, completeness scoring, full-text search
- **Inventory ledger** — Shopify-style states (available / on hand / committed / incoming / unavailable) that only move through business actions; append-only movements, safe against overselling
- **Prices** per SKU and currency; idempotent writes across the API
- **Sync engine** — job queue, CSV import/export, Shopify and WooCommerce adapters, field-level authority rules, a conflict queue for human decisions
- **Orders** — multi-store order aggregation, customers, fulfilment write-back, outbound webhooks (HMAC-SHA256 signed)
- **Platform** — Vue admin console, REST API under `/v1` (OpenAPI at `/v1/docs`), RBAC, scoped API tokens, append-only audit log

## Tags

- `latest` — the latest stable release
- `3` — the latest stable 3.x release (what the release compose file uses)
- `3.2` — the latest stable 3.2.x release
- `3.2.0` — one specific release
- `1`, `2` — the last 1.x / 2.x releases (they no longer move)

Pre-releases (for example `1.0.0-beta.1`) are published under their full version tag only and never move `latest`.

**Upgrading** is a tag change and a restart: database migrations run automatically on start and the data volumes are left untouched.

## Links

- Source code, documentation and issues: [github.com/playwjj/cataloghound](https://github.com/playwjj/cataloghound)
- Deployment guide: [docs/deployment.md](https://github.com/playwjj/cataloghound/blob/main/docs/deployment.md)
- Licence: MIT
