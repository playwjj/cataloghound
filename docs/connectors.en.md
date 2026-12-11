# Channel connector guide (protocol v1)

> From CatalogHound v2.7. Chinese version: [connectors.md](connectors.md).
> Status: **v1 frozen** (from v2.7.3) - the reference connector (WooCommerce) has passed the acceptance checklist on a real store. Within v1 only backward-compatible additions are made (new optional fields, new operations or capabilities); incompatible changes go into v2 only (`/chp/v2`, with a new major version in `describe.protocol`), and v1 stays supported.

CatalogHound has Shopify, WooCommerce, the file channel and the manual store built in. Other platforms (Amazon, eBay, your own shop software...) are no longer built in one by one; they connect through a **connector**: a separate process that offers one store's platform operations to CatalogHound over this protocol. Whoever needs a channel builds and accepts it on its own, without holding up the main line.

## The plain-English version first

Think of the core as headquarters and the connector as its clerk posted at one platform. Headquarters keeps the books, the rules and the schedule; the clerk only runs errands: translate headquarters' standard instructions into the platform's language, carry them out, and report the result back faithfully. The clerk keeps no books, makes no decisions and never goes out on its own.

In practice it runs like this:

1. The merchant creates a connection in CatalogHound with the connector's address and secret. The core first calls `describe` to ask three things: who are you (platform), what can you do (capabilities), and which fields can you store and read back faithfully (comparable fields).
2. Before pushing a product, the core asks `products.findBySku` "do you already have these SKUs?" - update what exists, create only what does not, so nothing is ever duplicated.
3. When pushing stock, the core attaches "I believe it is X right now" (the `changeFrom` field below) so the connector checks before writing; if the number has moved, the write is refused and recomputed, never blindly overwritten.
4. When the platform gets a new order, the connector may not push the order into the core; it can only knock via events and say "something changed" - the core then pulls it itself.
5. Every write carries a one-time `Idempotency-Key`: if a call is retried after a timeout, the connector recognises the key and returns the first result again instead of writing to the platform a second time.

Understand these five steps and the field tables below are just detail.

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

`product.push`, `product.pull`, `inventory.push`, `order.pull`, `fulfillment.push`, `collection.sync`, `product.translations` (v1.1) - declare only what is implemented; CatalogHound only calls operations of declared capabilities. `comparableFields` lists the fields the platform stores and returns faithfully (`title`, `descriptionHtml`, `vendor`, `productType`, `price`, `compareAtPrice`, `barcode`); only those are compared three-way.

### Operations

Data shapes are those of the built-in adapters (`apps/api/src/channels/model.ts`, `collections-model.ts`); the common shapes are copied into the Data shapes section below, so you do not have to read the source first - for anything finer, the source wins.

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
| `collections.list` / `get` / `members` | see the collections part of Data shapes | |
| `collections.create` / `update` / `addMembers` / `removeMembers` / `reorder` / `delete` (write) | see the collections part of Data shapes | `{}` or `{ externalId }` |
| `translations.locales` (v1.1) | `{}` | `[{ locale, primary, published }]`, or `null` when the platform cannot list its languages |
| `translations.get` (v1.1) | `{ externalId, locales }` | `{ <locale>: { title?, descriptionHtml?, seoTitle?, seoDescription? } }` - only values the platform has |
| `translations.set` (v1.1, write) | `{ externalId, content: { <locale>: { <field>: value \| null } } }` | `{ problems: [{ locale, message }] }`; `null` = remove that translation |

Pagination: the `cursor` / `page` format of `products.list`, `orders.pull` and `collections.list` is defined by the connector; the core does not interpret it and passes it back unchanged. A `next` of `null` means there is no further page.

### Protocol 1.1: translations (CatalogHound 3.1)

A backward-compatible addition; 1.0 connectors keep working unchanged. A connector that stores multi-language content declares `product.translations` and implements the three `translations.*` operations. Localized fields are `title`, `descriptionHtml`, `seoTitle`, `seoDescription`; locales are BCP 47 codes. The core:

- calls `translations.set` after `products.upsert` succeeded, only for the store's non-primary languages (from `translations.locales`; when that returns `null` every content language is sent and per-language `problems` are reported to the merchant);
- sends only fields whose main value is set, and `null` for a field it sent before that is now empty;
- never fails the product on translation problems: report them in `problems` rather than as an error, and keep going with the other languages;
- calls `translations.get` only when the merchant pulls translations; return just what the platform has (skip stale translations if the platform knows them).

## Data shapes

Conventions: money is always a decimal string (e.g. `"14.25"`, never a number); weights are grams; times are ISO 8601 strings. Where an optional field being absent means something different from `null`, the field says so.

### describe (the connector's self-description)

| Field | Meaning |
|---|---|
| `protocol` | `"1"` or `"1.1"` (major version 1; CatalogHound since 3.1 answers `"1.1"`) |
| `platform` / `displayName` | platform identifier / display name |
| `capabilities` | the capability array (above) |
| `comparableFields` | fields the platform stores and returns faithfully; only these are compared three-way |
| `collections.ruleFields` | rule fields the platform can evaluate itself, mapped to their operators, e.g. `{"vendor": ["equals"]}`; leave out anything it cannot evaluate - the core falls back to materialising those collections |
| `collections.singleLocationRuleFields` | rule fields that are only equivalent when the store has a single stock location |
| `collections.pricesInStoreCurrency` | whether rule prices are compared in the store currency (if so, rule prices must match the library currency) |
| `collections.memberOrder` | whether the member order of a manual collection can be set |
| `collections.sortOrder` | whether the platform keeps a collection sort order (if not, sort is neither sent nor compared) |
| `collections.descriptionFormat` | `html` = descriptions are sent as-is; `text` = plain text (tags are stripped before sending, e.g. WooCommerce) |

### Product (core -> connector, the `product` of `products.upsert`)

| Field | Meaning |
|---|---|
| `title` | product name |
| `descriptionHtml` | description (HTML) |
| `vendor` / `productType` | brand / platform category; either may be an empty string |
| `status` | `active` / `draft` / `archived` |
| `options` | option axes, e.g. `[{"name": "Size", "values": ["S", "M"]}]`; an empty array when there are none |
| `variants` | the variant array (below) |
| `images` | optional; **absent = leave the platform's images alone** |
| `seo` | optional (v1.1) `{ title, description }` in the main language, sent only when the library has an SEO title or description; absent = leave the platform's SEO fields alone |
| `metafields` | optional platform metafields `[{namespace, key, type, value}]` |

Each entry of `variants`:

| Field | Meaning |
|---|---|
| `internalId` | the core's variant id; the platform ignores it, results are matched back by it |
| `externalId` | the platform's variant id; set when already linked, `null` for a new product |
| `sku` | variant SKU |
| `optionValues` | e.g. `{"Size": "M"}`; an empty object when there are no options |
| `price` / `compareAtPrice` | price / compare-at price (decimal strings); `null` when there is no price |
| `barcode` | barcode, or `null` |
| `weightGrams` | weight in grams, or `null` |
| `position` | order, starting at 1 |

The `products.upsert` response is `{ externalId, variants: [{ sku, externalId, inventoryItemExternalId }] }` - report back the ids the platform assigned to each variant; the core stores the mapping, so the next push is an update, not a create.

### Product (connector -> core, returned by `products.get` / `findBySku` / `list`)

Almost the same shape, plus: the product carries its `externalId` (the platform product id); each variant carries `inventoryItemExternalId` (the platform's inventory item id, which stock operations address by; when the platform has no separate inventory item concept, use the variant's own id) and an optional `stock: [{ locationExternalId, quantity }]` (per-location stock when the connector can read it; the core uses it to seed stock on import / link).

Rule of thumb: **return empty or `null` for anything the platform cannot read back - never invent values.** The core only three-way-compares fields declared in `comparableFields`; a wrong value in an undeclared field will not raise a conflict, it will just pollute imported data.

### Stock (each entry of `items` in `inventory.set`)

| Field | Meaning |
|---|---|
| `inventoryItemExternalId` / `variantExternalId` / `productExternalId` | the platform's inventory item / variant / product id (addressing; use whichever the platform locates stock by - WooCommerce uses the variant) |
| `locationExternalId` | a location id (one returned by `locations.list`) |
| `quantity` | the available quantity to set |
| `changeFrom` | the quantity the core believes the platform currently has; `null` = do not check, just write |

`changeFrom` is the heart of compare-and-set, so here it is in plain words: just before pushing, the core read the platform and saw "it was 10 a moment ago"; it puts that 10 into `changeFrom`, meaning "check it is still 10 before you write". The connector then:

- current value equals `changeFrom` -> write, and return `{ ok: true }`;
- it differs (say an item just sold in the shop) -> **do not write**; return `{ ok: false, stale: true, current: <current value> }`. The core recomputes from the new value and pushes again - the connector never merges anything itself;
- any other failure (platform error, bad input) -> return `{ ok: false, stale: false, message: "<reason>" }`.

`inventory.get` returns the current available quantity for each item addressed the same way, or `null` when it cannot be read.

### Order (each order returned by `orders.pull` / `orders.get`)

| Field | Meaning |
|---|---|
| `externalId` / `name` | platform order id / platform order number |
| `placedAt` / `updatedAt` | placed / last updated time; `pull` is ordered by `updatedAt` ascending, and `since` is the progress marker the core hands back |
| `currency` | currency |
| `financialStatus` | payment status in the platform's own words (e.g. `paid`, `pending`, `refunded`) |
| `fulfillmentStatus` | `unfulfilled` / `partially_fulfilled` / `fulfilled` |
| `cancelledAt` | cancellation time; `null` when not cancelled |
| `reservesStock` | whether this order holds stock (e.g. WooCommerce orders awaiting payment do not) |
| `subtotalPrice` / `totalDiscounts` / `totalTax` / `totalPrice` | decimal strings |
| `email` / `customerName` / `shippingAddress` / `billingAddress` | buyer contact and addresses (give what exists, `null` otherwise) |
| `lines` | the order lines (below) |

Each line: `{ externalId, sku, variantExternalId, title, quantity, currentQuantity, fulfilledQuantity, price, totalDiscount }`. `currentQuantity` is what remains after refunds / removed lines (equal to `quantity` when nothing happened); the core uses it to work out what is still to ship.

### Fulfilment (the `request` of `orders.fulfill`)

`{ lines: [{ lineExternalId, quantity }], tracking: { company, number, url } | null, notifyCustomer, complete }`.

`complete` says "this shipment covers everything still to ship on this order". On a platform that can only complete whole orders (WooCommerce has no partial-fulfilment state): when `complete` is `false`, **refuse with a clear error** instead of holding the shipment back yourself - the core shows the reason to the merchant, who ships once the order is whole.

### Collections

`collections.create` takes `{ collection, productExternalIds }`, `update` takes `{ externalId, collection }`, and `addMembers` / `removeMembers` / `reorder` take `{ externalId, productExternalIds }`. The `collection` shape:

| Field | Meaning |
|---|---|
| `title` / `descriptionHtml` | name / description |
| `sortMode` | `manual` / `alpha_asc` / `alpha_desc` / `price_asc` / `price_desc` / `created_desc` |
| `rules` | where membership comes from - three cases, below |
| `image` | optional; absent = leave the platform image alone, `null` = remove it |

`rules` is the key concept of collections, with three cases:

- **an object** `{ matchMode: "all" | "any", rules: [{ field, operator, value }] }`: the platform computes membership from the rules itself (rule sync);
- **`null`**: membership is a list owned by the core (materialised) - on `create` the list is in `productExternalIds`, afterwards it changes through `addMembers` / `removeMembers`;
- **absent** (`update` only): do not touch the platform's current membership source.

A platform collection returned by `collections.get` / `list` looks like `{ externalId, title, descriptionHtml, handle, sortMode, ruleBased, rules, untranslatable, productsCount }`. When a platform sort order has no local equivalent, return `sortMode` as `"unsupported:<platform value>"`; conditions that cannot be translated back into local rules go into `untranslatable` with an explanation, with `rules` holding what could be translated (or `null`). `collections.members` returns the platform product ids, in collection order.

## Worked examples

Taken (sanitised) from the reference connector's traffic against a real store; safe to use as templates.

The `GET /chp/v1/describe` response (WooCommerce connector):

```json
{
  "protocol": "1",
  "platform": "woocommerce",
  "displayName": "WooCommerce",
  "capabilities": ["product.push", "product.pull", "inventory.push", "order.pull", "fulfillment.push", "collection.sync"],
  "comparableFields": ["title", "descriptionHtml", "price", "compareAtPrice", "barcode"],
  "collections": {
    "ruleFields": {},
    "singleLocationRuleFields": [],
    "pricesInStoreCurrency": true,
    "memberOrder": false,
    "sortOrder": false,
    "descriptionFormat": "text"
  }
}
```

A `products.upsert` request (creating a product; an update also carries the top-level `externalId`):

```json
{
  "product": {
    "title": "Connector Test Product",
    "descriptionHtml": "",
    "vendor": "",
    "productType": "",
    "status": "active",
    "options": [],
    "variants": [
      { "internalId": "01J…VAR1", "sku": "TEE-001", "optionValues": {}, "price": "14.25", "compareAtPrice": null, "barcode": null, "weightGrams": null, "position": 1 }
    ],
    "metafields": []
  },
  "externalId": null
}
```

Its response:

```json
{ "externalId": "1001", "variants": [{ "sku": "TEE-001", "externalId": "1002", "inventoryItemExternalId": "1003" }] }
```

An `inventory.set` request (set one variant at one location to 12, provided it is still 10) and its two possible per-item answers:

```json
{
  "items": [
    { "inventoryItemExternalId": "1003", "variantExternalId": "1002", "productExternalId": "1001", "locationExternalId": "default", "quantity": 12, "changeFrom": 10 }
  ],
  "idempotencyKey": "9f2c…"
}
```

```json
[{ "ok": true }]
```

```json
[{ "ok": false, "stale": true, "current": 7 }]
```

The second answer says: the platform is at 7, not 10, so nothing was written; the core will recompute from 7 and push again.

An `orders.fulfill` request (completing an order, with a tracking number):

```json
{
  "orderExternalId": "2001",
  "request": {
    "lines": [{ "lineExternalId": "3001", "quantity": 2 }],
    "tracking": { "company": null, "number": "SF123456", "url": null },
    "notifyCustomer": false,
    "complete": true
  }
}
```

Its response is `{ "externalId": "4001" }` (or `{ "externalId": null }` when the platform has no fulfilment id).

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
