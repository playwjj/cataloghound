# Channel connector guide (protocol v1)

> From CatalogHound v2.7. Chinese version: [connectors.md](connectors.md).
> Status: **v1 frozen** (from v2.7.3) - the reference connector (WooCommerce) has passed the acceptance checklist on a real store. Within v1 only backward-compatible additions are made (new optional fields, new operations or capabilities); incompatible changes go into v2 only (`/chp/v2`, with a new major version in `describe.protocol`), and v1 stays supported.

CatalogHound has Shopify, WooCommerce, the file channel and the manual store built in. Other platforms (Amazon, eBay, your own shop software...) are no longer built in one by one; they connect through a **connector**: a separate process that offers one store's platform operations to CatalogHound over this protocol. Whoever needs a channel builds and accepts it on its own, without holding up the main line.

## Division of work

| CatalogHound (core) | Connector |
|---|---|
| The sync engine: what to send and when, three-way comparison and the conflict queue, collection take-over and sync modes, stock and order booking, the per-connection sync lock, the job queue and retries | Platform operations only: read and write products, stock, orders, shipments, collections |
| Decides when and in which order to call; never calls one connection concurrently | Stateless or with a little state of its own; never syncs on its own initiative, never caches business data |

## Transport

- `GET {endpoint}/chp/v1/describe` -> the connector's self-description (protocol version, platform, capabilities, comparable fields, collection capabilities);
- `POST {endpoint}/chp/v1/{operation}`, JSON request and response.
- Headers: `Authorization: Bearer <connector secret>` (the secret entered on the connection, same as in the connector), `CatalogHound-Protocol: 1`, `CatalogHound-Connection: <connection id>`; writes also carry an `Idempotency-Key`: a new key per call, kept by that call's retries. A connector that sees a key it has already handled should **replay the first result** without writing to the platform again (keep keys at least 24 hours); the same content under a new key is a new write (for example overwriting a channel-side change) and must be performed. Temporary failures (429 / 5xx) and authentication failures are not replayed. `serveConnector` does this for you.
- A connector whose `describe.protocol` major version is not 1 is refused.

### Capabilities

`product.push`, `product.pull`, `inventory.push`, `order.pull`, `fulfillment.push`, `collection.sync` - declare only what is implemented; CatalogHound only calls operations of declared capabilities. `comparableFields` lists the fields the platform stores and returns faithfully (`title`, `descriptionHtml`, `vendor`, `productType`, `price`, `compareAtPrice`, `barcode`); only those are compared three-way.

### Operations

Data shapes are those of the built-in adapters (`apps/api/src/channels/model.ts`, `collections-model.ts`).

| Operation | Request | Response |
|---|---|---|
| `test` | `{}` | `{ ok, message, details? }` |
| `locations.list` | `{}` | `[{ id, name }]` |
| `products.get` | `{ externalId }` | a product or `null` |
| `products.findBySku` | `{ skus }` | products containing those SKUs |
| `products.list` | `{ cursor }` | `{ products, next }` |
| `products.upsert` (write) | `{ product, externalId }` | `{ externalId, variants: [{ sku, externalId, inventoryItemExternalId }] }` |
| `inventory.set` (write) | `{ items, idempotencyKey }` | per item `{ ok: true }`, `{ ok: false, stale: true, current }` (compare-and-set lost) or `{ ok: false, stale: false, message }` |
| `inventory.get` | `{ items }` | per item a quantity or `null` |
| `orders.pull` | `{ since, page }` | `{ orders, next }` (oldest update first) |
| `orders.get` | `{ externalId }` | an order or `null` |
| `orders.fulfill` (write) | `{ orderExternalId, request }` | `{ externalId }` |
| `collections.list` / `get` / `members` | see the collection model | |
| `collections.create` / `update` / `addMembers` / `removeMembers` / `reorder` / `delete` (write) | see the collection model | `{}` or `{ externalId }` |

### Errors

A non-2xx response has the body `{ "error": { "code", "message" } }`:

| Status | Meaning | What CatalogHound does |
|---|---|---|
| 401 / 403 | wrong secret or platform credentials | the job fails, no retry |
| 404 | the object does not exist | `null` for get operations |
| 409 / 422 | the platform refused this item | recorded on the item, the job goes on |
| 429 / 5xx | temporary | retried with backoff |

### Events (connector -> CatalogHound)

Connectors push no business data; they can only **report changes**: `POST /v1/channels/connections/{id}/events` with `{"type":"orders.changed"}` and an API token holding `sync.operate`; CatalogHound then pulls.

## The three compliance rules (mandatory)

1. **The library is authoritative**: connectors read and write faithfully and never merge or rewrite on their own; overwriting one-sided changes (logged) and queueing two-sided ones as conflicts is the core's job - a connector must not get around it (for example by "correcting" pushed values on the platform).
2. **Nothing is read or written unless taken over**: platform objects (collections in particular) that the merchant has not explicitly taken over in CatalogHound are neither read nor written; connectors only answer the core's calls - no scanning, syncing or caching of their own.
3. **The three sync modes stay computable**: `describe.collections` truthfully declares the rule fields and operators the platform can evaluate, whether it keeps a sort order and its description format, so the landing form of every collection × channel (rules synced / members synced / not synced with the reason) can be computed and shown by the core.

## Acceptance checklist (same standard as built-in channels, on a real store)

- [ ] `describe` is right; a wrong secret gets 401;
- [ ] products: first push creates, a price change is pushed, a channel-only change is overwritten and logged, a two-sided change becomes a conflict;
- [ ] stock: pushed per location; compare-and-set conflicts are retried;
- [ ] orders: pulled (including cancellations and partial shipments); after a shipment write-back the channel status agrees;
- [ ] collections (if declared): members-synced and rules-synced landing, taking over opens no conflicts, objects not taken over are never read or written;
- [ ] a write replayed with the same idempotency key returns the first result without writing again; the same content under a new key is written;
- [ ] on 5xx / 429 the job succeeds after retrying; on 401 it fails at once.

## Reference connector: WooCommerce

Ships in the CatalogHound image and doubles as a template:

```bash
CONNECTOR_SECRET=<a random string of 16+ characters> \
WOO_SITE_URL=https://shop.example.com WOO_CONSUMER_KEY=ck_… WOO_CONSUMER_SECRET=cs_… \
CONNECTOR_PORT=8790 node dist/connectors/woocommerce.js
```

From the image: `docker run -e CONNECTOR_SECRET=… -e WOO_SITE_URL=… -e WOO_CONSUMER_KEY=… -e WOO_CONSUMER_SECRET=… -p 8790:8790 --entrypoint node passport888/cataloghound dist/connectors/woocommerce.js` (the state file goes to the image's writable volume `/data/connector/` by default - mount `/data` to keep it - or wherever `CONNECTOR_STATE_FILE` says; the connector checks at start that it can write it and exits with a message if not).

In CatalogHound create a connection on the "Connector" platform with the connector's address and the same secret; after testing it, it works like a built-in channel. For orders pulled at once (optional) give the connector `CATALOGHOUND_URL`, `CATALOGHOUND_TOKEN` (`sync.operate`), `CATALOGHOUND_CONNECTION_ID` and `WOO_WEBHOOK_SECRET`, and point a WooCommerce "Order updated" webhook at `{connector}/woo-webhook`.

To write a new connector: implement a `ChannelClient` (the interface the built-in adapters implement) and call `serveConnector({ client, describe, secret, port })` (`apps/api/src/channels/connector-server.ts`) - or implement the protocol above in any language.
