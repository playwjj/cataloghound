# API Guide

> English version. The [Chinese original](api.md) is canonical.
> Companion docs: [Proposal](proposal.md), [Architecture and Authorisation](architecture-auth.md), [Deployment and Releases](deployment.en.md), [Outbound Webhooks](webhooks.md)

CatalogHound is API-first: everything the admin console can do goes through the same REST API, and third-party systems (your own storefront, an ERP, scripts) integrate through it too. This guide is the human-readable contract — authentication, permissions, pagination, errors and idempotency are pinned down here; per-endpoint request/response fields live in the OpenAPI document served by the instance itself. The behaviour described matches v3.2.x (bulk changes, saved views, sync health and reorder alerts in v3.2, multi-language content in v3.1, data quality, readiness and notifications in v3.0, connectors in v2.7, purchasing in v2.6, shipping batches and gifts in v2.5, the file channel in v2.2 / v2.4, order review in v2.1, collections in v2.0; everything else is unchanged since v1.4.1).

## 1. Overview

- Base path: every endpoint lives under `/v1`, e.g. `https://<your-domain>/v1/products`. Requests and responses are JSON (file uploads use `multipart/form-data`; file downloads excepted).
- Online OpenAPI: every instance serves its own machine-readable spec and browsing UI —
  - `GET /v1/openapi.json`: the full OpenAPI 3.0 document;
  - `GET /v1/docs`: Swagger UI.
  - Both **require sign-in by default** (session cookie or API token); anonymous access returns 401. Set the environment variable `API_DOCS_PUBLIC=true` to make them public again (e.g. for debugging on a private network).
- Field-level detail is not repeated here: parameters, request bodies and response shapes (including response schemas for the main resources) are all in the OpenAPI document. This guide provides the grouped index in section 8.

## 2. Authentication

Two kinds of identity; use either:

### Session cookie (browser / admin console)

`POST /v1/auth/login` with username and password sets a session cookie (`ch_session`, HttpOnly + Secure + SameSite=Strict — use HTTPS). The response body carries `expiresAt` (sessions last 12 hours). If the account has two-factor authentication enabled, follow up with `POST /v1/auth/login/second-factor` to submit the code.

Forced password change: a newly created administrator, or one whose password was reset, carries the `mustChangePassword` flag. Until the password is changed, every call except the password endpoint returns `403` (code `password_change_required`). Call `PUT /v1/auth/password` first.

### API tokens (programmatic access)

- A token is an opaque random string shaped like `chk_...` (not a JWT); the server stores only a hash. Send it as `Authorization: Bearer chk_...`.
- Create tokens in the console or via `POST /v1/api-tokens` (requires `tokens.manage`). **The full token is shown exactly once, in the creation response**; afterwards only its prefix is visible. If you lose it, revoke it (`DELETE /v1/api-tokens/{id}`) and create a new one.
- A token's permissions are the set of permission points chosen at creation, and must be a **subset of the creator's own permissions**. An optional `expiresAt` makes the token expire automatically.
- Tokens and session users pass through the same permission checks; everything below about permissions applies to both.

### Reading the permission annotations in OpenAPI

Each operation in the spec carries one of two extension fields:

- `x-required-permissions: ["catalog.read", ...]`: the caller must hold all listed permission points;
- `x-public: true`: a public endpoint (login, health check, signed media links, inbound webhooks) — no sign-in needed;
- Neither field: any signed-in caller may use it, but a few endpoints run additional checks in the handler — those special cases are named one by one in section 3, which is authoritative for them.

## 3. Permission Model at a Glance

Authorisation is layered: identity (user or token) → role / permission set → **permission points**. There are 25 permission points in total:

| Permission | Meaning |
|---|---|
| `catalog.read` | View the product library |
| `catalog.write` | Edit products, variants and media |
| `catalog.publish` | Publish product versions |
| `catalog.structure` | Manage categories, attributes and templates |
| `collections.read` | View collections (v2.0) |
| `collections.write` | Create and edit collections, their members and rules (v2.0) |
| `purchasing.read` | View suppliers and purchase orders (v2.6) |
| `purchasing.write` | Manage suppliers and purchase orders (v2.6; receiving is also allowed with inventory.write) |
| `inventory.read` | View inventory, the ledger and locations |
| `inventory.write` | Record inventory movements (receive, count, ship…) |
| `inventory.locations` | Manage locations (warehouses) |
| `pricing.write` | Edit prices |
| `sync.operate` | Trigger sync jobs and resolve conflicts |
| `orders.read` | View orders pulled from channels |
| `orders.fulfill` | Mark orders fulfilled and send tracking to the channel |
| `orders.review` | Review held orders (approve / reject) and manage review rules (v2.1) |
| `customers.read` | View customers and their contact details |
| `customers.write` | Edit customer tags and notes |
| `webhooks.manage` | Manage outbound webhooks |
| `channels.manage` | Manage channel connections and credentials |
| `users.manage` | Manage administrators |
| `roles.manage` | Manage roles and permissions |
| `tokens.manage` | Manage API tokens |
| `audit.read` | View the audit log |
| `settings.manage` | Manage system settings |

Six preset roles (custom roles and combinations can be defined in the console):

| Role | Permissions |
|---|---|
| `super_admin` | Everything (`*`) |
| `admin` | All 24 except `roles.manage` (role management is reserved to super_admin) |
| `editor` | catalog.read / catalog.write / catalog.publish / pricing.write / inventory.read / collections.read / collections.write / purchasing.read / purchasing.write |
| `warehouse` | catalog.read / inventory.read / inventory.write / orders.read / orders.fulfill / purchasing.read |
| `sync_operator` | catalog.read / inventory.read / orders.read / orders.fulfill / orders.review / customers.read / sync.operate / collections.read / purchasing.read |
| `readonly` | catalog.read / inventory.read / orders.read / collections.read / purchasing.read |

Insufficient permission always returns `403`, with `details.missing` listing the missing permission points.

### Special endpoints (not governed by a single permission point)

- `GET /v1/settings`: holders of `settings.manage` get the **full** settings (including the global two-factor policy); every other authenticated caller gets only the display subset `{timezone, defaultCurrency, completenessThreshold, defaultLocale, contentLocales}`. Writing settings (`PUT`) always requires `settings.manage`.
- `GET /v1/dashboard`: gated per section — each data section needs its matching read permission (inventory.read / orders.read / customers.read / sync.operate / channels.manage / webhooks.manage / settings.manage) and you only receive the sections you may see. If you can see no section at all, the response is `403` (with `details.missing` listing all section permissions) — never an empty 200 shell.
- Reading channel connections (list, detail, mappings, remote locations): either `channels.manage` **or** `sync.operate`. Writing and connection tests require `channels.manage`. Triggering sync (the sync/* endpoints) requires `sync.operate`.
- The sync conflict list (`GET /v1/sync/conflicts`): `sync.operate` or `channels.manage`. `GET /v1/sync/summary` only needs sign-in, but its counts are always zero without one of those two permissions.
- Jobs are **data-scoped**: a job is visible (list, detail, logs) only to its creator and to holders of `sync.operate` or `audit.read`; jobs you cannot see return 404 as if they did not exist. Downloading a job's output file (export CSVs, import receipts, …) is stricter: only the creator or a holder of `users.manage`; everyone else gets 404. Cancelling or retrying a job: the creator or a holder of `sync.operate`.
- Imports and exports (`POST /v1/imports`, `/v1/exports`) check per entity: imports need the entity's write permission (products `catalog.write`, inventory `inventory.write`, prices `pricing.write`); exports need the read permission (products `catalog.read`, inventory `inventory.read`, prices `catalog.read`).

## 4. Pagination and List Conventions

All list endpoints follow exactly one of two conventions:

### The paginated envelope family

The response shape is always:

```json
{ "data": [ ... ], "page": 1, "pageSize": 20, "total": 137 }
```

Query parameters are always `page` (default 1), `pageSize` (default 20, maximum 200) and `sort` (a field name; prefix with `-` for descending, e.g. `sort=-updatedAt`; a field outside the endpoint's allow-list falls back to the default order rather than erroring), plus each endpoint's own filters (see the OpenAPI document).

Endpoints: `GET /v1/products`, `/v1/categories`, `/v1/attributes`, `/v1/locations`, `/v1/media`, `/v1/users`, `/v1/audit-logs`, `/v1/prices`, `/v1/inventory/levels`, `/v1/inventory/movements`, `/v1/orders`, `/v1/customers`, `/v1/jobs`, `/v1/sync/conflicts`, `/v1/channels/connections`.

### The bare-array family (small reference data)

The response is a plain JSON array — no envelope, no total, no pagination parameters. Endpoints: `GET /v1/roles`, `/v1/permissions`, `/v1/api-tokens`, `/v1/channels/platforms`, `/v1/webhook-topics`, `/v1/webhook-subscriptions`.

### Common rule

Both families reject **unknown query parameters with 422** (`validation_failed`; details name the offending parameter, e.g. `property limit should not exist`) — a mistyped parameter is never silently ignored, so send exactly the parameters listed in the OpenAPI document. Request bodies are whitelist-validated the same way; unknown fields return 422.

## 5. Error Contract

Every error response uses the same envelope:

```json
{ "error": { "code": "validation_failed", "message": "Request validation failed", "details": [ "quantity must be an integer" ] } }
```

`details` may be absent. It comes in two shapes: **validation errors use a string array** (one message per field); **domain errors use an object** (e.g. `{ "missing": ["catalog.write"] }` on 403, `{ "lines": [...] }` for inventory checks). Branch on `code` when parsing; never assume one fixed shape for `details`.

| Status | Code (typical) | When |
|---|---|---|
| 400 | `invalid_json` | The body is not valid JSON, or a non-JSON Content-Type was sent to a JSON route |
| 401 | `unauthorized` | Not signed in / session expired / token invalid |
| 403 | `forbidden` | Insufficient permission (`details.missing` names the missing points); also `password_change_required` while a forced password change is outstanding |
| 404 | `not_found` | The resource does not exist — including "exists but not visible to you" cases (e.g. someone else's job), so existence is never leaked |
| 409 | `idempotency_in_progress`, … | State conflict: a request with the same idempotency key is still in progress |
| 413 | `payload_too_large` | Body too large (e.g. an import file over 20 MB) |
| 422 | `validation_failed` | Field validation failed; related codes include `idempotency_key_reused` (key reused for a different request) and domain codes such as `inventory_rejected` |
| 429 | `too_many_requests` | Repeated failed logins trigger rate limiting; the message states how many seconds to wait |

## 6. Idempotency and Concurrency

- **Every authenticated write** (POST / PUT / PATCH / DELETE) may carry an `Idempotency-Key` header (max 128 characters; longer returns 422). The server records the first execution's outcome per (caller, key) for 24 hours:
  - Same key + same body on retry → the first response is replayed verbatim (same status and body) with an `Idempotent-Replayed: true` response header; the handler does not run again;
  - Same key + different body → `422 idempotency_key_reused`;
  - Same key while the first request is still running → `409 idempotency_in_progress`;
  - A 5xx outcome is not recorded — the key is released and a retry is safe. 4xx outcomes are recorded and replayed.
- **File uploads** accept `Idempotency-Key` too, and the file itself (name, type and a hash of its bytes) is part of the request fingerprint — reusing a key with a different file counts as a different request.
- **Media uploads deduplicate by content**: uploading identical bytes to `POST /v1/media` again returns the existing asset (the response carries `deduplicated: true`) instead of creating a copy.
- Recording inventory movements (`POST /v1/inventory/movements`) is the only way to change stock; always send an `Idempotency-Key` there so a network retry cannot double-post.

## 7. Scalar Conventions

- **Money**: price fields (`amount`, `compareAtAmount`, …) are decimal strings such as `"19.90"`; the server also accepts JSON numbers (`19.9`) — the two forms are equivalent. Responses always use strings.
- **Quantities**: quantity fields on inventory movements and fulfilments accept integers and integer strings (`"7"` is fine; `"7.5"` returns 422).
- **Currency**: `currency` is an ISO 4217 string such as `"USD"` or `"SGD"` (the OpenAPI document once mislabelled it as an object; fixed in v1.4.x to string).
- **Booleans and times**: native JSON booleans; timestamps are ISO 8601 UTC strings.

## 8. Endpoint Index by Group

Method + path + purpose + required permission. "Signed in" means any authenticated identity (session or token). For field-level detail, consult the online OpenAPI document.

### Authentication and Sessions

| Endpoint | Purpose | Permission |
|---|---|---|
| `POST /v1/auth/login` | Log in with username + password; sets the session cookie | Public |
| `POST /v1/auth/login/second-factor` | Login step two: submit the two-factor code | Public |
| `POST /v1/auth/logout` | Log out | Signed in |
| `GET /v1/auth/me` | Current identity and permissions | Signed in |
| `PUT /v1/auth/password` | Change your own password (also the forced-change path) | Signed in |
| `GET /v1/auth/sessions` | Your sign-in sessions / devices | Signed in |
| `DELETE /v1/auth/sessions` | Revoke your other sessions | Signed in |
| `DELETE /v1/auth/sessions/{id}` | Revoke one session | Signed in |
| `GET /v1/auth/two-factor` | Your two-factor status | Signed in |
| `POST /v1/auth/two-factor/setup` | Start two-factor enrolment | Signed in |
| `POST /v1/auth/two-factor/enable` | Confirm and enable two-factor | Signed in |
| `DELETE /v1/auth/two-factor` | Remove your two-factor enrolment | Signed in |

### Users, Roles and Tokens

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/users` | Administrator list (paginated envelope) | users.manage |
| `POST /v1/users` | Create an administrator | users.manage |
| `GET /v1/users/{id}` | Administrator detail | users.manage |
| `PATCH /v1/users/{id}` | Edit an administrator (roles, active flag, …) | users.manage |
| `PUT /v1/users/{id}/password` | Reset a user's password | users.manage |
| `DELETE /v1/users/{id}/two-factor` | Clear a user's two-factor enrolment | users.manage |
| `GET /v1/roles` | Role list (bare array) | users.manage |
| `POST /v1/roles` | Create a custom role | roles.manage |
| `GET /v1/roles/{id}` | Role detail | users.manage |
| `PATCH /v1/roles/{id}` | Edit a role's permission set | roles.manage |
| `DELETE /v1/roles/{id}` | Delete a role | roles.manage |
| `GET /v1/permissions` | All permission points (bare array) | Signed in |
| `GET /v1/api-tokens` | Token list (bare array, prefixes only) | tokens.manage |
| `POST /v1/api-tokens` | Create a token (full string returned this once only) | tokens.manage |
| `DELETE /v1/api-tokens/{id}` | Revoke a token | tokens.manage |

### Settings and Overview

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/settings` | Read settings (full or display subset — see section 3) | Signed in (full needs settings.manage) |
| `PUT /v1/settings` | Update settings | settings.manage |
| `GET /v1/stats` | Library statistics (products / SKUs / published counts, …) | catalog.read |
| `GET /v1/dashboard` | Dashboard sections (subset per section permission) | Signed in + any section permission |
| `GET /v1/health` | Health check | Public |

### Categories and Attributes

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/categories` | Category tree list (paginated envelope) | catalog.read |
| `POST /v1/categories` | Create a category | catalog.structure |
| `GET /v1/categories/{id}` | Category detail | catalog.read |
| `PATCH /v1/categories/{id}` | Edit a category | catalog.structure |
| `POST /v1/categories/{id}/archive` / `/restore` | Archive / restore a category | catalog.structure |
| `GET /v1/categories/{id}/attributes` | Attribute definitions bound to the category | catalog.read |
| `PUT /v1/categories/{id}/attributes` | Set the category's attribute bindings | catalog.structure |
| `GET /v1/categories/{id}/template` | The category's effective attribute template | catalog.read |
| `GET /v1/attributes` | Attribute definitions (paginated envelope) | catalog.read |
| `POST /v1/attributes` | Create an attribute definition | catalog.structure |
| `GET /v1/attributes/{id}` | Attribute detail | catalog.read |
| `PATCH /v1/attributes/{id}` | Edit an attribute | catalog.structure |
| `POST /v1/attributes/{id}/archive` / `/restore` | Archive / restore an attribute | catalog.structure |

### Collections (v2.0)

A collection is a merchant-defined merchandising group (a product can be in many), orthogonal to the category tree: a category says what a product *is* (one per product), a collection says where it is *sold or promoted* (many-to-many). Membership is either a manual list (`manual`) or rules (`rule`: a flat rule list combined with `all` / `any`, no nesting) - never both. Rule fields: `title`, `brand`, `category` (`equals` / `not_equals` / `within` / `not_within`; within includes sub-categories), `price` and `compare_at_price` (in the library default currency; any active variant matching counts), `inventory_available` (available stock summed over every variant and location), `on_sale`. Rules are evaluated in SQL, so preview, sync and counts always agree.

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/collections` | List (paginated; member count and per-store sync summary; filters `q` / `status` / `membershipMode`) | collections.read |
| `POST /v1/collections` | Create (optionally with `productIds` or `rules`) | collections.write |
| `POST /v1/collections/preview` | Evaluate unsaved rules | collections.read |
| `GET /v1/collections/{id}` | Detail (rules, member count) | collections.read |
| `PATCH /v1/collections/{id}` | Edit title, description, image, sort order (`lockVersion` optimistic lock) | collections.write |
| `DELETE /v1/collections/{id}` | Archive (store collections are not deleted) | collections.write |
| `POST /v1/collections/{id}/restore` | Restore | collections.write |
| `GET /v1/collections/{id}/members` | Members (manual list or the current rule result; paginated) | collections.read |
| `PUT` / `POST /v1/collections/{id}/members` | Replace / add manual members | collections.write |
| `DELETE /v1/collections/{id}/members/{productId}` | Remove a member | collections.write |
| `POST /v1/collections/{id}/members/reorder` | Move the given members to the top, in order | collections.write |
| `PUT /v1/collections/{id}/rules` | Set rules; changing `membershipMode` is the explicit conversion (rule→manual keeps the current result as the list, manual→rule drops the list; both audited) | collections.write |
| `POST /v1/collections/{id}/preview` | Rule preview (hit count + a page of products) | collections.read |
| `GET /v1/collections/{id}/channels` | Per connection: sync mode (`rules` / `materialized` / `none`) and the reason | collections.read |
| `POST /v1/collections/{id}/channels/{connectionId}` | Start syncing to that store (created there on the next push) | sync.operate |
| `DELETE /v1/collections/{id}/channels/{connectionId}` | Stop syncing (the store collection is left as it is; `?archiveLocal=true` also needs collections.write) | sync.operate |
| `POST /v1/collections/{id}/channels/{connectionId}/delete-remote` | Delete the store collection (dangerous; a job) | channels.manage |
| `POST /v1/channels/connections/{id}/sync/collections` | Push the synced collections (a job) | sync.operate |
| `POST /v1/channels/connections/{id}/collections/discover` | List the store's collections to choose from (a job; see its result) | sync.operate |
| `POST /v1/channels/connections/{id}/collections/adopt` | Take selected store collections over (claim a library collection or create one) | sync.operate + collections.write |

WooCommerce (from v2.3): Woo has no collection object, so collections live in the product category taxonomy - CatalogHound creates one top-level reserved category, `CatalogHound Collections` (slug `ch-collections`); each collection is a direct sub-category of it, and members are the products that carry that sub-category. Woo cannot evaluate rules, keeps no product order within a category and stores category descriptions as text, so on Woo every collection is sent as a member list, sort order is not synced and descriptions go out as plain text. The category import skips the reserved root's whole subtree, collection reads only look at its direct children, product pushes never change product categories, and a deleted root is recreated.

Sync follows the product rules: the library is authoritative; a store-only change is overwritten and logged; a field changed on both sides to different values becomes a conflict (`objectType: "collection"`, fields `title` / `descriptionHtml` / `sortMode` / `rules`). Store collections that were not taken over are never read or written; store products that are not linked to library products are left out of member comparison and never removed.

### Products, Variants and Media

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/products` | Product list (paginated envelope; filter by status/category/brand, …) | catalog.read |
| `POST /v1/products` | Create a product | catalog.write |
| `POST /v1/products/batch-update` | Batch-update product fields | catalog.write |
| `GET /v1/products/{id}` | Product detail (variants, media, stock totals) | catalog.read |
| `PATCH /v1/products/{id}` | Edit a product | catalog.write |
| `POST /v1/products/{id}/archive` / `/restore` | Archive / restore a product | catalog.write |
| `POST /v1/products/{id}/publish` | Publish (creates the published snapshot) | catalog.publish |
| `GET /v1/products/{id}/published` | The current published snapshot | catalog.read |
| `GET /v1/products/{id}/versions` | Published version list | catalog.read |
| `GET /v1/products/{id}/versions/{no}` | One version's snapshot | catalog.read |
| `PUT /v1/products/{id}/media` | Set the product's media set and variant links | catalog.write |
| `GET /v1/products/{id}/channels` | The product's channel mappings and sync state | catalog.read |
| `POST /v1/products/{id}/variants` | Add a variant to a product | catalog.write |
| `GET /v1/variants/{id}` | Variant detail | catalog.read |
| `PATCH /v1/variants/{id}` | Edit a variant | catalog.write |
| `POST /v1/variants/{id}/archive` / `/restore` | Archive / restore a variant | catalog.write |
| `GET /v1/variants/by-sku/{sku}` | Look up a variant by SKU | catalog.read |
| `GET /v1/variants/{id}/prices` | Variant prices | catalog.read |
| `PUT /v1/variants/{id}/prices` | Set variant prices | pricing.write |
| `GET /v1/media` | Media library list (paginated envelope) | catalog.read |
| `POST /v1/media` | Upload media (deduplicated by content hash) | catalog.write |
| `GET /v1/media/{id}` | Media asset detail | catalog.read |
| `PATCH /v1/media/{id}` | Edit media (filename/caption, …) | catalog.write |
| `GET /v1/media/{id}/file` | Download the original file | catalog.read |
| `GET /v1/media/{id}/public`, `/public/{filename}` | Signed public image links (for channel storefronts to fetch) | Public (signature-checked) |
| `GET /v1/metafields` | Read metafields (by owner object) | catalog.read |
| `PUT /v1/metafields` | Set a metafield | catalog.write |
| `DELETE /v1/metafields/{id}` | Delete a metafield | catalog.write |

### Inventory and Prices

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/locations` | Location list (paginated envelope) | inventory.read |
| `POST /v1/locations` | Create a location | inventory.locations |
| `GET /v1/locations/{id}` | Location detail | inventory.read |
| `PATCH /v1/locations/{id}` | Edit a location | inventory.locations |
| `POST /v1/locations/{id}/archive` / `/restore` | Archive / restore a location | inventory.locations |
| `GET /v1/inventory/levels` | Stock levels per location (paginated envelope) | inventory.read |
| `POST /v1/inventory/movements` | Record a stock movement (the only way to change stock) | inventory.write |
| `GET /v1/inventory/movements` | The stock ledger (paginated envelope) | inventory.read |
| `GET /v1/inventory/movements/{id}` | One movement's detail | inventory.read |
| `GET /v1/inventory/skus/{sku}` | Stock lookup by SKU | inventory.read |
| `PATCH /v1/inventory/items/{id}` | Update a single inventory item | inventory.write |
| `GET /v1/inventory/verify` | Ledger consistency check | inventory.read |
| `GET /v1/prices` | Price list (paginated envelope) | catalog.read |
| `POST /v1/prices/batch` | Batch price setting | pricing.write |

### Orders and Customers

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/orders` | Order list (paginated envelope; filter by `reviewStatus`) | orders.read |
| `GET /v1/orders/{id}` | Order detail (review status and reasons, `timeline`, buyer `note`) | orders.read |
| `POST /v1/orders/{id}/fulfillments` | Fulfil and write tracking back to the channel (422 while the order is not released by review) | orders.fulfill |
| `POST /v1/orders/{id}/fulfillments/{fulfillmentId}/retry` | Send a failed shipment again (v3.0; 422 when its lines no longer fit - record a new shipment) | orders.fulfill |
| `GET /v1/customers` | Customer list (paginated envelope) | customers.read |
| `GET /v1/customers/{id}` | Customer detail | customers.read |
| `PATCH /v1/customers/{id}` | Edit customer tags/notes | customers.write |

### Order review (v2.1)

Each order is checked once against the enabled rules when it is first pulled: hitting any rule makes it `held`, otherwise it is `auto_approved`; orders that arrive already shipped or cancelled are `not_required`; orders that existed before the upgrade are `approved`. Only `auto_approved`, `approved` and `not_required` orders can ship. Review gates shipping only: stock is still reserved when the order is pulled (unchanged) and the channel order is never modified; after rejecting, cancel the order in the store - its stock is released when the cancellation is pulled. With no enabled rules nothing is held.

Rules are fixed types with parameters (no expression language): `amount_over {amount, currency}`, `risk_words {words[], fields[name|address|note|email]}`, `incomplete_address {require[name|address1|city|zip|country|phone], allowNoAddress}`, `duplicate_order {withinHours}` (same buyer, same items within the window), `stock_problem {unmatchedLines, stockErrors, oversold}`, `always_review {connectionIds[], customerIds[], customerTags[]}`.

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/order-review/rules` | Rules (bare array) | orders.review |
| `POST /v1/order-review/rules` | Create a rule | orders.review |
| `PATCH /v1/order-review/rules/{id}` | Edit a rule (name, enabled, params, position) | orders.review |
| `DELETE /v1/order-review/rules/{id}` | Delete a rule (held orders keep their status) | orders.review |
| `GET /v1/order-review/queue` | Review queue (paginated; `type` groups by rule type, `status=held|rejected`) | orders.review |
| `GET /v1/order-review/summary` | Held count and counts per rule type | orders.read |
| `POST /v1/order-review/approve` | Approve in bulk (`orderIds`, optional `note`; rejected orders can be approved too) | orders.review |
| `POST /v1/order-review/reject` | Reject in bulk (`orderIds`, required `note`, written to the order timeline) | orders.review |

### Channel connectors (v2.7; protocol v1 frozen from v2.7.3)

Platform `connector`: platforms without a built-in adapter connect through a separate connector process; the protocol is in [connectors.en.md](connectors.en.md). A connection's capabilities come from the connector's self-description (read and stored when the connection is tested). Connectors report changes with `POST /v1/channels/connections/{id}/events` (`{"type":"orders.changed"}`, sync.operate, 202; an order pull follows).

### Purchasing (v2.6)

Documents only: suppliers, purchase orders, deliveries in parts; no payables, payments, invoices, tax, approvals or price comparison. Stock goes through the ledger only: **ordering** records each line's quantity as incoming stock at the receiving warehouse; each **delivery** (per line, in parts) is one `receive` movement turning incoming into on-hand stock (if incoming was lowered by hand, the rest is received directly); a delivery cannot exceed what is still open (change the order to receive more); changing an ordered quantity adjusts incoming by the difference and cannot go below what arrived; **cancelling** releases what has not arrived, received stock stays. Statuses: `draft` → `ordered` → `partially_received` → `received`, or `cancelled`.

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/suppliers` | Suppliers (paginated; `q`, `includeArchived`) | purchasing.read |
| `POST /v1/suppliers`, `PATCH /v1/suppliers/{id}` | Create / edit a supplier (code immutable) | purchasing.write |
| `POST /v1/suppliers/{id}/archive` / `/restore` | Archive / restore | purchasing.write |
| `GET /v1/purchase-orders` | Purchase orders (paginated; `status` (incl. `open`), `supplierId`, `q`) | purchasing.read |
| `POST /v1/purchase-orders` | Create a draft (lines: `sku`, `quantity`, `unitCost`) | purchasing.write |
| `GET /v1/purchase-orders/{id}` | Detail (lines, received, open, deliveries) | purchasing.read |
| `PATCH /v1/purchase-orders/{id}` | Edit (`lockVersion` optimistic lock; lines replaced) | purchasing.write |
| `POST /v1/purchase-orders/{id}/order` | Place the order (records incoming) | purchasing.write |
| `POST /v1/purchase-orders/{id}/receive` | Record a delivery (`lines`: `lineId` or `sku` + `quantity`) | purchasing.write or inventory.write |
| `POST /v1/purchase-orders/{id}/cancel` | Cancel (releases open incoming) | purchasing.write |

### Shipping: warehouses, merged and split shipments, gifts (v2.5)

All local; orders in the stores are never changed. **Warehouses**: an order line can be allocated to a warehouse (`locationId`, default the order's); allocating moves its stock reservation (release at the old warehouse, commit at the new, through the ledger); the suggestion is the highest-priority warehouse with enough stock. **Shipment batches**: lines of orders released by review that are still to ship, grouped by warehouse and buyer/address - several orders of one buyer to one address merge into one batch, an order with lines in two warehouses splits into two. Shipping a batch records a (partial) fulfillment with the same tracking on each of its orders; store orders get it through the usual write-back. **Gifts**: gift rules (order total above / contains SKUs) are checked once when an order first arrives; a gift is a local line that reserves and ships stock, is never written to the store, is released when the order is cancelled and ships when the order is fully shipped.

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/shipping/suggestions` | Lines to ship: current warehouse, suggested warehouse, stock per warehouse (optional `orderIds`, comma separated) | orders.read |
| `POST /v1/orders/{id}/lines/{lineId}/location` | Allocate a line to a warehouse (its reservation moves) | orders.fulfill |
| `POST /v1/orders/{id}/gifts/{giftId}/location` | Allocate a gift to a warehouse | orders.fulfill |
| `POST /v1/shipping/batches/plan` | Create shipment batches (optional `orderIds`) | orders.fulfill |
| `GET /v1/shipping/batches` | Batches (paginated; `status`) | orders.read |
| `GET /v1/shipping/batches/{id}` | Batch detail | orders.read |
| `POST /v1/shipping/batches/{id}/ship` | Ship a batch (tracking) | orders.fulfill |
| `DELETE /v1/shipping/batches/{id}` | Cancel an open batch (its lines go back to the to-ship list) | orders.fulfill |
| `GET` / `POST /v1/gift-rules`, `PATCH` / `DELETE /v1/gift-rules/{id}` | Gift rules | orders.review |

### Channels and Sync

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/channels/platforms` | Supported platforms (bare array) | Signed in |
| `GET /v1/channels/connections` | Connection list (paginated envelope; credentials masked) | channels.manage or sync.operate |
| `POST /v1/channels/connections` | Create a connection | channels.manage |
| `GET /v1/channels/connections/{id}` | Connection detail | channels.manage or sync.operate |
| `PATCH /v1/channels/connections/{id}` | Edit a connection (credentials, location mapping, …) | channels.manage |
| `DELETE /v1/channels/connections/{id}` | Delete a connection | channels.manage |
| `POST /v1/channels/connections/{id}/enable` / `/disable` | Enable / disable a connection | channels.manage |
| `POST /v1/channels/connections/{id}/test` | Test a connection | channels.manage |
| `GET /v1/channels/connections/{id}/mappings` | The connection's external-ID mappings | channels.manage or sync.operate |
| `GET /v1/channels/connections/{id}/remote-locations` | Locations on the channel side | channels.manage or sync.operate |
| `PUT /v1/channels/connections/{id}/sync-settings` | Update sync settings (currency, switches, …) | channels.manage |
| `POST /v1/channels/connections/{id}/webhooks` | Register order webhooks on the channel (needs PUBLIC_URL) | channels.manage |
| `POST /v1/channels/connections/{id}/sync/products` | Push products (async job) | sync.operate |
| `POST /v1/channels/connections/{id}/sync/inventory` | Push inventory (async job) | sync.operate |
| `POST /v1/channels/connections/{id}/sync/orders` | Pull orders (async job) | sync.operate |
| `POST /v1/channels/connections/{id}/sync/link` | Pull and link/import products (async job) | sync.operate |
| `POST /v1/channels/connections/{id}/sync/translations` | Pull translations from the store into empty library fields (async job, v3.1) | sync.operate |
| `GET /v1/sync/conflicts` | Sync conflict queue (paginated envelope) | sync.operate or channels.manage |
| `POST /v1/sync/conflicts/{id}/resolve` | Resolve one conflict | sync.operate |
| `GET /v1/sync/summary` | Sync overview counts | Signed in (zero without the permissions above) |

### Data Quality and Channel Readiness (v3.0)

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/readiness/summary` | Per connection that receives products: how many products are ready / have warnings / are blocked (bare array) | catalog.read |
| `GET /v1/products/{id}/readiness` | One product's readiness and issues for each connection | catalog.read |
| `GET /v1/channels/connections/{id}/readiness-rules` | The connection's readiness rules (factory rules for its platform are written on first read) | catalog.read |
| `PUT /v1/channels/connections/{id}/readiness-rules` | Replace all rules (`{rules:[{check,severity,categoryId,params,enabled}]}`); one rule per check and scope | channels.manage |
| `POST /v1/channels/connections/{id}/readiness-rules/reset` | Back to the factory rules | channels.manage |
| `GET /v1/quality/health` | Data health scan: duplicate barcodes, unused media, stale drafts (`staleDraftDays`, default 90), prices of zero or below, products without a category; read only | catalog.read |
| `POST /v1/quality/fixes` | Confirmed clean-up: `{action: archive_media \| archive_drafts, ids}`; each item re-checked, archived and audited; returns `{done, skipped}` | catalog.write |

- Checks (`check`): `title`, `description` (`params.minLength`), `images` (`params.min`), `variants`, `price` (`params.currency`, default the store currency; zero or below counts as missing), `barcode`, `weight`, `category`, `brand`, `completeness` (`params.min`). `severity`: `block` keeps the product out of pushes, `warn` only flags it. A category rule replaces the general rule of the same check (deepest category wins); a disabled category rule turns that check off there.
- `GET /v1/products` gains the filter `readinessConnectionId` + `readiness` (`ready`, `warning`, `blocked`, `not_ready`); with `withReadiness=true` each row carries `readiness: [{connectionId, status, issues}]`.
- When products are pushed (by hand or automatically), blocked products are not sent: the job result's `blocked` count and `blockedProducts` (product, code, issues) give the reasons; `conflictsOpened` counts conflicts this run opened.

### Multi-language content (v3.1)

- **Settings**: `defaultLocale` (the language the product fields are written in, default `en`) and `contentLocales` (up to 30 BCP 47 codes, e.g. `["fr","de","pt-BR"]`; codes are canonicalised, the main language cannot be one of them). Removing a language hides its translations from the API but keeps them.
- **Products**: new main fields `seoTitle` (≤255) and `seoDescription` (≤1024). `GET /v1/products/{id}` returns `translations: {<locale>: {name, description, seoTitle, seoDescription}}` for the current content languages. `POST`/`PATCH` accept `translations` with the same shape: per locale, only the fields given change; `null` or empty clears a field, a locale with every field empty is deleted, `{<locale>: null}` deletes it. A locale that is not a content language is refused (422). Translations are part of the draft: they reach the published snapshot (`/published`, `/versions/{no}`) when the product is published, and are audited.
- **Push**: after a product is written, its published translations go to stores whose connection has the capability `product.translations` (Shopify: needs the `read_locales` and `write_translations` scopes). Only languages the store has are sent (when the store cannot list them, each is tried and the store's answer reported); only fields whose main value is set; a field cleared in the library is removed from the store. Unchanged translations are not re-sent. Translation problems never fail the product: the job result counts `translationsSent` and `translationProblems` and the job log says what happened. Stores without the capability (WooCommerce) log once that translations are not sent.
- **Pull** (`sync/translations`): for linked, non-archived products, fills only **empty** library translation fields from the store (never overwrites); result `{checked, updated, fieldsFilled, failed, errors}`. Publish afterwards to send them on.
- **Readiness**: new check `translations` (`params.locales`, default every content language): a product needs a translated name, and a translated description when the main description is set. The issue's `detail.missing` is `[{locale, fields}]`.
- **Files**: the generic product CSV/XLSX has the optional columns `seo_title`, `seo_description` and `<field>@<locale>` (`name@fr`, `description@fr`, `seo_title@fr`, `seo_description@fr`); export includes them when some product has values (or with `columns` containing `seo` / `translations`); on import empty cells leave values unchanged. The mapper recognises headers such as `Title (fr)` or `Description [pt-BR]`.
- `GET /v1/products?withPrices=true[&priceCurrency=EUR]`: each row carries `prices: [{variantId, sku, currency, amount, compareAtAmount}]` for its active variants (library currency by default) - used by the list's inline price editing; save with `POST /v1/prices/batch`.

### Bulk changes, saved views, sync health, reorder alerts (v3.2)

| Endpoint | Purpose | Permission |
|---|---|---|
| `POST /v1/bulk/preview` | Plan a bulk change without saving: `{operation, productIds}` → `{summary:{items, changes, unchanged, errors, products}, items}`; each item has `key`, `kind`, `label`, `before`, `after`, `status` (`change` / `same` / `error`), `message` and `fingerprint` | per operation (below) |
| `POST /v1/bulk/apply` | Apply it as one batch: `{operation, productIds, expected}` where `expected` maps item `key` → the preview's `fingerprint`; an item whose value or lock version changed since the preview is refused ("Changed since the preview") and the rest applied. Returns the batch with its items | per operation |
| `GET /v1/bulk/batches` | Batch history (page envelope; `operation` filter): operator, rows, succeeded, failed, status `done` / `partial` / `failed` / `undone` / `partly_undone`, `undoable` | catalog.read |
| `GET /v1/bulk/batches/{id}` | One batch with every item (before / after / status / message) | catalog.read |
| `POST /v1/bulk/batches/{id}/retry` | Run the operation again for the products whose items failed (a new batch with `retryOf`) | per operation |
| `POST /v1/bulk/batches/{id}/undo` | Put back the values from before, newest first. Items changed since the batch are `kept`; publishing and pushes are not undone; stock is reversed by a `correction` movement. Adds `undoResult: {undone, kept, failed}` | per operation |
| `GET /v1/views?list=products\|orders\|inventory` | Your saved views (filters `query`, `columns`, `isDefault`) | signed-in user (not API tokens) |
| `POST /v1/views`, `PATCH /v1/views/{id}`, `DELETE /v1/views/{id}` | Save / change / delete a view (name unique per list, one default per list, at most 50); `DELETE` returns the deleted view so it can be re-created (undo) | signed-in user |
| `GET /v1/reorder-points` | Reorder points with `available`, `incoming`, `projected`, `below`, `suggestedQuantity`, supplier (own or last ordered from, `supplierFromHistory`); filters `q`, `locationId`, `below=true` | inventory.read |
| `PUT /v1/reorder-points` | `{items:[{sku, locationId, minQuantity, reorderQuantity?, supplierId?}]}`, all or nothing; `minQuantity: null` removes; returns `{set, removed}` | inventory.write |
| `POST /v1/reorder/purchase-orders` | `{items:[{sku, locationId, quantity, supplierId}]}` → draft purchase orders, one per supplier and warehouse, at the last unit cost; nothing is placed | purchasing.write |
| `GET /v1/sync/health?days=7` | Per connection: `state` (`healthy` / `attention` / `failing` / `disabled`), last connection test, connector describe (protocol, capabilities), jobs (total / succeeded / failed / running / `successRate`), last job and last success, top failure reasons, latest failed jobs and failed shipments (each retryable), open conflicts, products not ready | sync.operate or channels.manage |

- **Operations** (`operation.type`): `edit` (grid: `{currency?, rows:[{productId, name?, brand?, categoryId?, tags?, prices?:[{variantId, amount}]}]}`; catalog.write and/or pricing.write), `price` (`{currency, field: price|compareAt, mode: percent|amount|set, value, rounding: none|00|99|95}`; pricing.write), `stock` (`{locationId, mode: add|subtract|set, quantity, reason, note?}`, reason required, through the ledger; inventory.write), `fields` (`{categoryId?, brand?, addTags?, removeTags?, attributes?, replace?:{field: name|description, find, replace, matchCase?}}`; catalog.write; SKU codes are never changed), `status` (`{action: publish|archive|restore}`; catalog.publish for publish), `collection` (`{collectionId, action: add|remove}`, manual collections; collections.write), `push` (`{connectionId}`, one sync job; sync.operate). At most 500 products per change; runs synchronously; every batch is audited (`bulk.applied`, `bulk.undone`).
- **Tags**: products have `tags` (up to 50, 64 characters each, case-insensitive unique), set with `POST`/`PATCH /v1/products`; library-only - not versioned and not sent to stores. `GET /v1/products/tags` lists them with counts.
- `GET /v1/products` gains the filters `tag`, `missingBarcode=true` (an active variant without barcode), `belowReorderPoint=true` and `ids` (comma-separated, at most 200).
- The to-do inbox gains `reorder` (SKUs at or below their reorder point; inventory.read).
- **Import check diff**: checking a product import session records, for products that exist, what would change: each row outcome may carry `changes: [{field, from, to}]` (on the product's first row) and the new status `unchanged`; `GET /v1/imports/sessions/{id}/rows?filter=changes` lists new and changed rows; `lastCheck.counts` gains `unchanged`.

### Notifications and To-do (v3.0)

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/inbox` | `{unreadNotifications, todo}`; to-do lists only kinds the caller can act on (blocked products, conflicts, jobs failed in the last 7 days, orders whose shipment failed, orders held for review, orders with stock problems, connections failing their test), each with a count and a link | Signed in |
| `GET /v1/notifications` | Notifications (page envelope; `unread`, `kind` prefix): jobs failed / finished with problems / finished (your own), new sync conflicts; kept 30 days | Signed in |
| `POST /v1/notifications/read` | Mark read: `{ids}` or `{all: true}` | Signed in |

### Jobs, Import and Export

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/jobs` | Job list (paginated envelope, data-scoped) | Signed in (see section 3) |
| `GET /v1/jobs/{id}` | Job detail | Same as above |
| `GET /v1/jobs/{id}/logs` | Job logs | Same as above |
| `GET /v1/jobs/{id}/file` | Download a job's output file | Creator or users.manage |
| `POST /v1/jobs/{id}/cancel` | Cancel a job | Creator or sync.operate |
| `POST /v1/jobs/{id}/retry` | Retry a job | Creator or sync.operate |
| `POST /v1/imports` | Import (multipart; .csv, or the first sheet of an .xlsx, with our column names as the header; async job; supports dryRun) | Per-entity write permission |
| `POST /v1/exports` | Export (async job; `format` is `csv` (API default) or `xlsx`; products take `template=shopify|woocommerce` for that platform's product CSV (`currency` for prices), `filters.collectionId`, and `columns` to choose columns in the generic format; `entity=shipments` exports the orders to ship) | Per-entity read permission (shipments: orders.read) |
| `POST /v1/imports/{jobId}/rollback` | Roll back a finished import (once; stock reversed through the ledger, prices restored, orders cancelled, created products archived; async job) | Write permission of that entity |

#### File channel: map, check, fix (v2.2)

Any table (.xlsx / .csv, or cells pasted from a spreadsheet) starts an **import session**: the header row is located (title rows skipped), columns are guessed from header synonyms (including Shopify's export headers and common Chinese names) and cell contents, and a mapping can be saved as a named template that is applied automatically to files with the same header layout. Codes, SKUs and barcodes are always read as text; code cells Excel stored as numbers are flagged (leading zeros may already be lost). A check is a dry run over the mapped rows that reports each row as created / updated / skipped / error, with the column where known; cells can be corrected online and checked again; an import can send only the rows not imported yet. Product imports accept `price` / `compare_at_price` (library default currency); inventory imports go through the ledger (default action `count`).

| Endpoint | Purpose | Permission |
|---|---|---|
| `POST /v1/imports/sessions` | Upload .xlsx/.csv (multipart: `file`, `entity`) | Per-entity write permission |
| `POST /v1/imports/sessions/paste` | Paste a table (`entity`, `text`, tab separated, header row included) | Per-entity write permission |
| `GET /v1/imports/sessions/{id}` | Session: sheets, header row, column mapping (confidence and samples), mapping errors, code warnings, counts of the last check | Session creator (or users.manage) |
| `PATCH /v1/imports/sessions/{id}` | Change sheet / header row / mapping / apply a template | Same |
| `GET /v1/imports/sessions/{id}/rows` | Mapped rows with their outcome (`filter=all|errors|pending`) | Same |
| `PATCH /v1/imports/sessions/{id}/rows` | Correct cells (source row/column coordinates) | Same |
| `POST /v1/imports/sessions/{id}/check` | Check every row (dry-run job) | Same |
| `POST /v1/imports/sessions/{id}/import` | Import (`only=all|pending`; products take `mode`) | Same |
| `GET /v1/imports/sessions/{id}/errors` | Download the error rows (original columns + reason; xlsx marks problem cells; `format=xlsx|csv`) | Same |
| `POST /v1/imports/sessions/{id}/template` | Save the mapping as a named template (same name replaces) | Same |
| `GET /v1/import-templates` | Templates (bare array; filter `entity`) | Signed in |
| `DELETE /v1/import-templates/{id}` | Delete a template | Per-entity write permission |

#### Orders by file (v2.4)

`entity=orders` imports an orders file (one row per order line; rows with the same order number form one order; `order_number`, `sku` and `quantity` are required). The orders belong to the built-in "Manual / file orders" store (platform `manual`, created on the first import) and take the same path as channel orders: stock is reserved, customers are merged, review rules apply; an order number imported before is skipped. Once released by review, `POST /v1/exports` with `entity=shipments` lists what is left to ship; fill in the tracking columns after shipping and import the file as `entity=tracking`: manual orders are marked shipped locally (stock shipped), Shopify / WooCommerce orders get the tracking sent to the store; orders not released by review cannot ship. Order and tracking imports need `orders.fulfill`. CSV encodings are detected (UTF-8, UTF-16, GBK / GB18030); up to 100,000 rows per import.

### Outbound Webhooks and Audit

| Endpoint | Purpose | Permission |
|---|---|---|
| `GET /v1/webhook-topics` | Subscribable events (bare array) | webhooks.manage |
| `GET /v1/webhook-subscriptions` | Subscription list (bare array) | webhooks.manage |
| `POST /v1/webhook-subscriptions` | Create a subscription | webhooks.manage |
| `GET /v1/webhook-subscriptions/{id}` | Subscription detail | webhooks.manage |
| `PATCH /v1/webhook-subscriptions/{id}` | Edit a subscription | webhooks.manage |
| `DELETE /v1/webhook-subscriptions/{id}` | Delete a subscription | webhooks.manage |
| `POST /v1/webhook-subscriptions/{id}/rotate-secret` | Rotate the signing secret | webhooks.manage |
| `POST /v1/webhook-subscriptions/{id}/test` | Send a test delivery | webhooks.manage |
| `GET /v1/webhook-subscriptions/{id}/deliveries` | The subscription's deliveries | webhooks.manage |
| `GET /v1/webhook-deliveries/{id}` | One delivery's detail | webhooks.manage |
| `POST /v1/webhook-deliveries/{id}/redeliver` | Redeliver one delivery | webhooks.manage |
| `GET /v1/audit-logs` | Audit log (paginated envelope) | audit.read |
| `POST /v1/webhooks/channels/{id}` | Inbound channel order webhooks (platform signature verified) | Public (signature-checked) |

For outbound webhook events, signing and retry rules, see [webhooks.md](webhooks.md).

## 9. Change Notes (v1.4.x — Existing Integrators, Read This)

v1.4.0 introduced two **breaking changes** (that tag produced no images; the changes actually shipped with v1.4.1):

1. **Four list endpoints moved to the paginated envelope**: `GET /v1/categories`, `/v1/locations`, `/v1/attributes` and `/v1/channels/connections` now return `{data, page, pageSize, total}` instead of a bare array, and accept `page`/`pageSize`/`sort`. Clients parsing these four as bare arrays must be updated; all other list endpoints are unchanged (see the two families in section 4).
2. **The documentation endpoints require sign-in by default**: anonymous access to `GET /v1/openapi.json` and `/v1/docs` changed from 200 to 401; a session cookie or API token still works. To make them public again, the server operator sets `API_DOCS_PUBLIC=true`.

The same release added non-breaking improvements: response schemas and per-operation `x-required-permissions` annotations across the main resources in the OpenAPI document; corrected type annotations for nullable string fields (previously mislabelled as objects); malformed JSON bodies now return 400 `invalid_json`; and inventory quantity fields now accept integer strings.
