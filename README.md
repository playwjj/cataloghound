<p align="center">
  <img src="logo.png" alt="CatalogHound logo" width="160">
</p>

English | [简体中文](README.zh-CN.md)

# CatalogHound

**One standard product library for the whole company — open-source and self-hosted.**

CatalogHound is an open-source, self-hosted core product library (PIM / product master data). It brings product data scattered across systems and platforms into one unified, standardised master record, and serves it to your website, e-commerce channels and internal systems through a standard API and channel sync.

## Why

- **Unified**: one product library and one SKU coding system for the whole company — every system reads from the same source, instead of keeping its own copy that drifts out of sync.
- **Standardised**: category attribute templates, input validation and completeness checks, so data is compliant the moment it enters the library, not cleaned up after the fact.
- **Efficient**: bulk editing, import/export, full-text search and an API — change once, effective everywhere.

Channel sync (Shopify, WooCommerce, …) is an application layer, not the centre: the shape of the product library is defined by the company itself, and platforms are just downstream consumers. That is the fundamental difference from e-commerce ERPs — in those systems the product module exists to serve listing and orders; here the product library is the product.

## Status

**v1 is complete (milestones 1–5)**: platform base (sign-in, administrators, roles and permissions, API tokens, audit log, settings), the product library core (category tree, attribute templates, products and variants, media, draft/publish versions, completeness, full-text search, batch edit), the trading-layer base (multi-location inventory ledger, prices, idempotency keys), and background jobs with CSV import/export, channel connections with encrypted credentials, external ID mappings and metafields, and Shopify + WooCommerce sync (published products out, stock out, orders in, with a conflict queue for fields changed on both sides). Milestone 5 completes v1: customers merged across stores, fulfillment write-back, signed outbound webhooks ([docs](docs/webhooks.md)) and a dashboard. Current release: see [Releases](https://github.com/playwjj/cataloghound/releases). Feature reference: [docs/roadmap.md](docs/roadmap.md) (Chinese).

Design docs (Chinese):

- [Proposal](docs/proposal.md)
- [Data model](docs/data-model.md)
- [Architecture and authorization](docs/architecture-auth.md)
- [Deployment & releasing](docs/deployment.en.md)
- [API guide](docs/api.en.md)
- [Feature reference](docs/roadmap.md)

## Quick start

Runs the published image (`passport888/cataloghound`) with MariaDB; no source checkout needed:

```bash
mkdir cataloghound && cd cataloghound
curl -fsSLo docker-compose.yml https://github.com/playwjj/cataloghound/releases/latest/download/docker-compose.yml
curl -fsSLo .env https://github.com/playwjj/cataloghound/releases/latest/download/env.example
# edit .env: change every password, and set SECRET_KEY to the output of: openssl rand -base64 48
docker compose up -d
```

Open http://localhost:3000 and sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`. API docs: http://localhost:3000/v1/docs

Your own domain with automatic HTTPS (Caddy), nginx, backups, admin password recovery and two-factor sign-in: see [deployment](docs/deployment.en.md).

Upgrade: `docker compose pull && docker compose up -d`. Database migrations run on start; back up first (see [deployment](docs/deployment.en.md)). From a source checkout, build the image yourself with `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## Development

```bash
pnpm install
# Provide a MariaDB/MySQL and set DB_* etc. as in .env.example
pnpm dev:api           # API on http://localhost:3000
pnpm dev:web           # console on http://localhost:5173 (proxies /v1 to the API)
TEST_DB_PORT=3306 TEST_DB_PASSWORD=... pnpm test   # end-to-end tests; wipes the cataloghound_test database
```

Tests need a real MariaDB/MySQL (`TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USER` default `cataloghound`, `TEST_DB_PASSWORD`, `TEST_DB_NAME` default `cataloghound_test`; the name must contain `test`). The database is created if the user may create it; otherwise create it once as root: `CREATE DATABASE cataloghound_test; GRANT ALL ON cataloghound_test.* TO 'cataloghound'@'%';`

## Tech stack

- Backend: Node.js + TypeScript (NestJS; API-first, REST + OpenAPI, versioned under /v1)
- Database: MySQL / MariaDB
- Frontend: Vue 3 + TypeScript SPA admin console (login, admin management, roles & permissions, audit log)
- Deployment: docker-compose (API + MariaDB)

## Roadmap

- **v1**: product library core (categories / attribute templates / media / versions), inventory ledger, Shopify + WooCommerce sync, order aggregation, outbound API & webhooks
- **v2**: Amazon / eBay adapters, purchasing, order review & fulfilment (to be decided)

## License

[MIT](LICENSE) © 2026 playwjj
