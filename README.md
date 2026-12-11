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

**v1 (milestones 1–5) and v2 are complete.** Current release: see [Releases](https://github.com/playwjj/cataloghound/releases). Feature reference: [docs/roadmap.md](docs/roadmap.md) (Chinese).

- **v1**: platform base (sign-in, administrators, roles and permissions, API tokens, audit log, settings), the product library core (category tree, attribute templates, products and variants, media, draft/publish versions, completeness, full-text search, batch edit), the trading-layer base (multi-location inventory ledger, prices, idempotency keys), background jobs with CSV import/export, channel connections with encrypted credentials, external ID mappings and metafields, Shopify + WooCommerce sync (published products out, stock out, orders in, with a conflict queue for fields changed on both sides), customers merged across stores, fulfillment write-back, signed outbound webhooks ([docs](docs/webhooks.md)) and a dashboard.
- **v2**: collections (per-channel landing — rule-synced / materialised / not synced, with a reason — plus takeover of channel-side collections), order review, a file channel (mapping templates, platform-format import/export, import rollback), warehouse allocation and shipment batches, gift rules, purchasing (suppliers, purchase orders, partial receiving), and the **channel connector protocol v1** — new platforms are no longer built into the core; they join through independently developed connectors (see the diagrams below and the [connector guide](docs/connectors.en.md)).

## Features

- **Product library**: category tree with attribute templates, products and variants, media library, draft/publish versions, completeness checks, full-text search, batch edit, multi-language content (name, description and SEO per language)
- **Inventory & prices**: multi-location ledger (on hand / available / committed / incoming; append-only, balances replayable), multi-currency prices and compare-at prices, stock counts and adjustments, idempotency keys on all writes
- **Orders & fulfilment**: order aggregation across channels, review rules and a manual queue, allocation suggestions and shipment batches, gift rules, fulfillment write-back, tracking-number import and import rollback
- **Purchasing**: suppliers and purchase orders (ordering records incoming stock, partial receiving converts it to on-hand, cancelling releases what has not arrived)
- **Channel sync**: built-in Shopify, WooCommerce, file channel and manual store; collection takeover with a three-state sync mode per channel; field-level three-way compare with a conflict queue
- **Channel connectors**: protocol v1 (HTTP + shared secret); connectors perform platform operations only, the sync engine stays in the core; a reference WooCommerce connector ships in the same image
- **Data quality**: per-store readiness rules (block or warn) checked before every push, a data health scan (duplicate barcodes, zero prices, uncategorised products, unused media, stale drafts) with confirmed clean-ups
- **Console**: notifications and a to-do inbox, Cmd/Ctrl+K command palette, a getting-started checklist, errors that say where to fix them
- **Platform**: four-layer authorisation (20 permission points, preset roles), scoped API tokens, encrypted credential storage, append-only audit log, two-factor sign-in, signed outbound webhooks

## Architecture

```mermaid
flowchart TB
    WEB["Admin console (Vue SPA)"]
    EXT["External systems / integrators"]
    API["REST API /v1 + OpenAPI"]
    PIM["Product library<br/>categories · attribute templates · products · versions"]
    INV["Inventory ledger · prices · purchasing"]
    ORD["Orders · review · shipping · gifts"]
    SYNC["Sync engine<br/>three-way compare · conflict queue · collection takeover"]
    DB[("MariaDB")]
    BI["Built-in channels<br/>Shopify · WooCommerce · file · manual store"]
    CONN["Channel connector (separate process)"]
    PLAT["E-commerce platforms<br/>Shopify / WooCommerce / Amazon / eBay / custom stores …"]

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

The core ships as a single image (API, admin console, sync engine, background jobs). Channels come in two kinds: built-in channels run in-process with the core; connectors are separate processes that join through the protocol, and the core never sees platform details.

### Channel connectors

```mermaid
flowchart LR
    subgraph core["CatalogHound core"]
        ENG["Sync engine<br/>decides what to push and when<br/>conflicts · inventory & order posting"]
    end
    subgraph conn["Connector process (deployed separately)"]
        DESC["describe<br/>capabilities · comparable fields<br/>evaluable collection rules"]
        OPS["Platform operations<br/>products · inventory · orders · fulfilment · collections"]
    end
    PLAT["Platform-native API"]

    ENG -->|"1. describe / test: negotiate capabilities"| DESC
    ENG -->|"2. operation calls (Bearer secret + idempotency key)"| OPS
    OPS --> PLAT
    OPS -.->|"3. events: reports change only<br/>the core pulls afterwards"| ENG
```

A connector performs platform operations only: it never syncs on its own and caches no business data, and it must not read or write channel-side objects (collections above all) that the merchant has not explicitly taken over in the core. To build one, see the [channel connector guide](docs/connectors.en.md).

Design docs (Chinese):

- [Proposal](docs/proposal.md)
- [Data model](docs/data-model.md)
- [Architecture and authorization](docs/architecture-auth.md)
- [Deployment & releasing](docs/deployment.en.md)
- [API guide](docs/api.en.md)
- [Channel connector guide](docs/connectors.en.md)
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
TEST_DB_PORT=3306 TEST_DB_PASSWORD=<redacted> pnpm test   # end-to-end tests; wipes the cataloghound_test database
```

Tests need a real MariaDB/MySQL (`TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USER` default `cataloghound`, `TEST_DB_PASSWORD`, `TEST_DB_NAME` default `cataloghound_test`; the name must contain `test`). The database is created if the user may create it; otherwise create it once as root: `CREATE DATABASE cataloghound_test; GRANT ALL ON cataloghound_test.* TO 'cataloghound'@'%';`

## Tech stack

- Backend: Node.js + TypeScript (NestJS; API-first, REST + OpenAPI, versioned under /v1)
- Database: MySQL / MariaDB
- Frontend: Vue 3 + TypeScript SPA admin console (products, inventory, orders, purchasing, channels, system administration)
- Deployment: docker-compose (API + MariaDB); the reference connector ships in the same image and runs as a separate process

## Roadmap

- **v1**: product library core (categories / attribute templates / media / versions), inventory ledger, Shopify + WooCommerce sync, order aggregation, outbound API & webhooks ✅
- **v2**: collections & takeover, order review, file channel, allocation/shipping & gift rules, purchasing, channel connector protocol v1 ✅
- **v3.0**: data quality and channel readiness, notifications and to-do inbox, command palette, plain-language errors ✅
- **v3.1**: multi-language content (per-locale name, description and SEO; Shopify translations; connector protocol 1.1), autosave and keyboard-first editing, list column/density memory and inline price/status edits ✅
- **v3.2**: grid bulk edit with preview, batch history, retry and undo; saved views; sync health panel; reorder alerts with draft purchase orders; import diff preview; phone layout ✅
- **Next**: new platforms (Amazon, eBay, …) arrive as standalone connectors, developed and accepted on demand — they no longer ride the core release train; the core evolves the product library and the sync engine

## License

[MIT](LICENSE) © 2026 playwjj
