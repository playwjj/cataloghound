<p align="center">
  <img src="https://raw.githubusercontent.com/playwjj/cataloghound/main/logo.png" alt="CatalogHound" width="140">
</p>

# CatalogHound

**One standard product library for the whole company — open-source and self-hosted.**

CatalogHound is an open-source, self-hosted core product library (PIM / product master data). It brings product data scattered across systems and platforms into one unified, standardised master record, and serves it to your website, e-commerce channels and internal systems through a standard API and channel sync.

## Quick start (published image)

Save as `docker-compose.yml`, change every secret, then `docker compose up -d`:

```yaml
services:
  db:
    image: mariadb:11.4
    restart: unless-stopped
    environment:
      MARIADB_DATABASE: cataloghound
      MARIADB_USER: cataloghound
      MARIADB_PASSWORD: change-me
      MARIADB_ROOT_PASSWORD: change-me-too
    volumes:
      - db-data:/var/lib/mysql
    healthcheck:
      test: [CMD, healthcheck.sh, --connect, --innodb_initialized]
      interval: 5s
      timeout: 5s
      retries: 20

  api:
    image: passport888/cataloghound:latest
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      DB_HOST: db
      DB_PORT: 3306
      DB_USER: cataloghound
      DB_PASSWORD: change-me
      DB_NAME: cataloghound
      SECRET_KEY: change-me-to-a-long-random-string-of-32-chars-or-more
      ADMIN_PASSWORD: <MASKED_SECRET_002>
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

Open http://localhost:3000 and sign in as `admin` with the `ADMIN_PASSWORD` you set.

> Change every secret before the first start. `SECRET_KEY` encrypts the channel credentials stored in the database — use a long random value (for example `openssl rand -base64 48`) and do not change it afterwards, or stored credentials can no longer be decrypted.

Prefer a ready-made file? Every GitHub release attaches `docker-compose.yml` and `env.example` (copy it to `.env`); they run this image. To build from a source checkout instead: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`. See the deployment guide linked below.

## What you get

- **Product library core** — category tree, attribute templates with inheritance, products and variants, media library, draft → publish snapshots, completeness scoring, full-text search
- **Inventory ledger** — Shopify-style states (available / on hand / committed / incoming / unavailable) that only move through business actions; append-only movements, safe against overselling
- **Prices** per SKU and currency; idempotent writes across the API
- **Sync engine** — job queue, CSV import/export, Shopify and WooCommerce adapters, field-level authority rules, a conflict queue for human decisions
- **Orders** — multi-store order aggregation, customers, fulfilment write-back, outbound webhooks (HMAC-SHA256 signed)
- **Platform** — Vue admin console, REST API under `/v1` (OpenAPI at `/v1/docs`), RBAC, scoped API tokens, append-only audit log

## Tags

- `latest` — the latest stable release
- `1.0` — the latest stable 1.0.x release
- `1.0.0` — one specific release

Pre-releases (for example `1.0.0-beta.1`) are published under their full version tag only and never move `latest`.

**Upgrading** is a tag change and a restart: database migrations run automatically on start and the data volumes are left untouched.

## Links

- Source code, documentation and issues: [github.com/playwjj/cataloghound](https://github.com/playwjj/cataloghound)
- Deployment guide: [docs/deployment.md](https://github.com/playwjj/cataloghound/blob/main/docs/deployment.md)
- Licence: MIT
