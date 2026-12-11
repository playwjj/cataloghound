# Changelog

Each release's section below becomes its GitHub Release notes. Upgrading: see
[deployment → upgrade](docs/deployment.md#升级); migrations run on start.

## 3.2.3

- Fixed: the command palette could show "Nothing found" for a SKU that exists: while the search was still on its way it already said nothing was found, and Enter pressed right after typing opened the first page or action instead of the product. It now shows *Searching…*, and Enter waits for the results and opens the first one.
- Fixed: with an input method (for example Chinese pinyin), Enter and the arrow keys used to confirm the composition also acted in the palette; they are now left to the input method.
- Fixed: the reorder alerts and bulk changes pages no longer show the table's "No data" placeholder under the loading spinner (each page has its own empty message once loaded).
- Changed: the command palette finds pages and actions by their name in any interface language - "新手引导" finds *Getting started guide* in the English interface, and the other way round.
- Changed: searches (palette and product list) treat full-width characters and dash look-alikes typed by input methods (`ＷＯＯ－ＭＵＧ`, `–`, `—`) and invisible zero-width spaces as plain ASCII, so a SKU is found however it was typed.

## 3.2.2

Console polish from hands-on testing.

- Changed: lists (products, bulk changes, reorder alerts, sync health) no longer flash an empty state ("Total 0", the create / import buttons) before their data arrives.
- Changed: a product search or filter with no results now says so and offers *Clear filters* instead of a bare "No Data".
- New: the *Getting started* guide can be reopened at any time from the user menu or the command palette (it used to disappear for good once every step was done or it was hidden).
- Changed: bulk change history opens a batch at once (the items follow) and has a visible *Details* button; the open batch is highlighted.

## 3.2.1

- Fixed: editing a product's translation through the API with only some fields (for example `{"fr": {"name": "…"}}`) cleared the other fields of that language. Only the fields given now change, as documented; `null` or an empty value still clears a field, and `{"fr": null}` removes the language. The console and file imports were not affected (they always send every field).
- Fixed: when the Shopify app lacks the `read_locales` scope, the job log now says so once (and that every content language is tried), and a refused language is reported once per product instead of once per field.
- Fixed: an import now counts existing products it left exactly as they were as *unchanged* (new `unchanged` in the job result) instead of *updated*, so rolling back an import no longer claims that products were changed when they were not.
- Changed: the default image tag in `docker-compose.yml` and `.env.example` is now `3` (it was still `1`, which stays on the last 1.x release). **Installed with an older `docker-compose.yml` and the default tag?** Download it again or set `CATALOGHOUND_VERSION=3` in `.env`, then `docker compose pull && docker compose up -d`; see [deployment → upgrade](docs/deployment.en.md).
- Docs: the API reference now says it matches v3.2.x.

## 3.2.0

Work on many products at once, safely: every bulk change is previewed, recorded and can be undone. Also saved views, a sync health panel, reorder alerts and a console that works on a phone.

- New: **Bulk changes** - select products in the list (or "select all matching", up to 500) and choose *Bulk actions*:
  - **Edit in a grid**: name, brand, category, tags and price of each product in one table; changed cells are highlighted, fill a column for every row at once.
  - **Change prices**: by a percentage or fixed amount up or down, or set to a value; price or compare-at price; per currency; round to .00, .99 or .95.
  - **Adjust stock**: add, take off or set on hand at one warehouse, with a required reason; recorded as stock movements.
  - **Category, brand, tags, find & replace** in names or descriptions (SKU codes are never changed in bulk), **publish / archive / restore**, **add to / remove from a collection**, **push to a store**.
  - Every change is **previewed first** - each row with its value before and after, rows that would not change and rows that cannot be done - and applied as one batch. A row someone changed after the preview is refused and reported instead of overwritten.
  - **Bulk changes** page: who changed how many rows and what failed; **retry** the failed rows; **undo** a whole batch (rows changed since are kept as they are; publishing and pushes are not undone; stock is reversed with a correction movement). Everything is in the audit log.
- New: **Tags** on products - for finding and grouping in the library (filters, views, bulk changes); not sent to stores.
- New: **Saved views** - save the product list's filters, sort and columns under a name, switch between them, and make one the default when you open Products. New filters: tag, missing barcode, to reorder.
- New: **Sync health** - per store connection on one screen: job success rate, the main reasons jobs failed, failed jobs and failed shipments with a *Retry* button, open conflicts, products not ready, the last connection test (*Test now*) and the connector's protocol and capabilities.
- New: **Reorder alerts** - a reorder point per SKU and warehouse (one by one or pasted from Excel). SKUs whose available plus on-order stock is at or below it are listed, also in the to-do inbox; choose quantities and suppliers and create **draft purchase orders** in one step. Nothing is ordered automatically.
- New: **Import check shows the differences** - checking a product import now says for each existing product what would change (old → new value), marks rows that change nothing, and colours rows new / update / no change / error; filter on *New and changed*. An import can be rolled back from its session page.
- Changed: **Undo instead of "are you sure?"** - archiving a product and deleting a saved view, review rule or gift rule happen at once with an *Undo* button for a few seconds. Only what cannot be undone still asks first.
- Changed: **Phone layout** - below 768 px the menu opens from a button, dialogs use the full width and lists scroll sideways, so stock, order review, jobs, notifications and price changes work on a phone.
- Fixed: creating a supplier without a currency through the API returned an internal error; it now says that the currency is required.
- API: see [the API reference](docs/api.en.md#bulk-changes-saved-views-sync-health-reorder-alerts-v32) - `/v1/bulk/*`, `/v1/views`, `/v1/reorder-points`, `POST /v1/reorder/purchase-orders`, `GET /v1/sync/health`, `GET /v1/products/tags`, `tags` on products, the product filters `tag`, `missingBarcode`, `belowReorderPoint` and `ids`, import row `changes` and status `unchanged`. Migration `0016_bulk` adds five tables and runs on start.

## 3.1.0

Multi-language content, and a faster editor and product list.

- New: **Content languages** - Settings → Content languages: the main language the product fields are written in and the languages they are translated into (BCP 47 codes such as `fr`, `de`, `pt-BR`). Each product gets a translation of its name, description, SEO title and SEO description per language; an empty translation falls back to the main language. Translations are part of the draft and go out when the product is published. No machine translation and no per-language prices.
  - **Product page**: a Translations tab with a language switcher, the main content side by side and a marker on each missing field; the main SEO title and description are on the Basic tab.
  - **Shopify**: published translations are sent with each product push (Shopify translations API), only for languages the store has published or added, only changed ones, and a field cleared in the library is removed from the store. *Pull translations from the store* fills empty library fields from the store and never overwrites. Needs the app scopes `read_locales` and `write_translations`; without them products still sync and the job log says why translations were not sent.
  - **WooCommerce**: not supported - WooCommerce has no built-in multi-language content (WPML / Polylang keep their own data). The channel page says so, and pushes note it once in the job log.
  - **Readiness rules**: a new check, *Translations*, blocks or warns when a product lacks a translated name (and description, when the main one is set) for the chosen languages.
  - **Files**: the product CSV / XLSX gains `seo_title`, `seo_description` and per-language columns `name@fr`, `description@fr`, `seo_title@fr`, `seo_description@fr`; the column mapper recognises headers such as "Title (fr)". Empty cells leave a translation unchanged.
  - **Connector protocol 1.1** (backward compatible): an optional `seo` on products and the capability `product.translations` with the operations `translations.locales`, `translations.get` and `translations.set`. 1.0 connectors keep working; the reference WooCommerce connector is unchanged and covered by regression tests. See [the connector guide](docs/connectors.en.md).
- New: **Editing** - autosave of the draft a few seconds after a change (can be turned off), a save status next to the buttons (saving / saved at / not saved, retry), a warning before leaving with unsaved changes, field checks as you type (required name, length limits, SEO length hints), Ctrl/⌘+S to save, and previous / next product (Alt+↑ / Alt+↓) through the list you came from. Images: drop several at once, paste a copied image, drag tiles to reorder.
- New: **Product list** - choose columns and drag their widths (remembered in this browser), compact / normal / roomy rows, edit the price inline (per variant, library currency) and publish / archive / restore from the status tag, a selection kept across pages with "select all matching" (up to 500) for batch edits, filters in the address with a *Share link* button, and the keyboard: ↑/↓ (or j/k) to move, Enter to open, x to select, / to search.
- API: see [the API reference](docs/api.en.md#multi-language-content-v31) - `defaultLocale` and `contentLocales` in settings, `seoTitle`, `seoDescription` and `translations` on products and snapshots, `POST /v1/channels/connections/{id}/sync/translations`, the readiness check `translations`, `withPrices` on `GET /v1/products`. Migration `0015_i18n` adds two product columns and the `product_translations` table and runs on start.

## 3.0.0

Data quality first: products are checked against each store's rules before they are sent, the library can be scanned for problems, and the console says what went wrong and where to fix it. Also the fixes left over from v2.

- New: **Channel readiness rules** - per connection, what a product needs before it goes to that store: title, description (minimum length), images (minimum count), active variants, a price in the store currency, barcode, weight, category, brand, completeness. Each rule either *blocks sync* or only *warns*; a rule for a category replaces the general rule there. Every connection starts with factory rules for its platform (a missing title, active variant or price blocks; the rest warns) and they can be edited or reset under Channels → the store → Readiness rules.
  - **Pre-sync check**: blocked products are not sent (by hand or automatically). The job result lists each one with what is missing, instead of a store error.
  - The product list shows each product's readiness per store and filters on it; the product page shows the reasons; the channel page shows how many products are ready, have warnings or are blocked.
- New: **Data health** page - scans the library for duplicate barcodes, prices of zero or below, products without a category, unused media and drafts not touched for a while (90 days by default). Scanning changes nothing; unused media and stale drafts can be archived after confirmation, each recorded in the audit log.
- New: **Notifications and to-do** - a bell in the header. *To do* gathers the open work you may act on (products blocked from a store, sync conflicts, failed jobs, shipments that did not reach the store, orders to review or with stock problems, failing connections), each a link to the filtered list. *Notifications* tells you when a job failed, finished with problems or finished (your own), and when a sync opened new conflicts; mark read one by one or all at once; kept 30 days.
- New: **Command palette** - Cmd/Ctrl+K anywhere: find a product by code, name, SKU or barcode, an order by its number, jump to a page or start a common action from the keyboard.
- New: **Getting started** checklist on the dashboard of a new installation (categories → products → connect a store → first sync), and empty lists now say what to do next with a button for it.
- Changed: **Plain-language errors** - errors now say what happened and where to fix it (e.g. "Add a EUR price to these SKUs (product page → Prices)…"), list the affected items and keep the technical message folded away.
- Changed: re-pushing an unchanged product now leaves it alone ("unchanged" in the job result). Products are read back after each write, so values the store normalizes (Shopify fills an empty vendor with the shop name, rewrites description HTML) no longer count as changes. *Push all* has a force option for a full re-send.
- Fixed: deleting a collection's category from WooCommerce is now verified - if the host swallowed the DELETE, CatalogHound retries with a method override and reports an error rather than leaving the category behind.
- Fixed: a failed shipment can be sent again - from the order page or by retrying its job - as long as its lines still fit; otherwise you are told to record a new shipment.
- Fixed: shipping an order for a SKU this warehouse never received or counted no longer fails: what is on hand ships, the rest of the reservation is released and the order timeline notes it.
- Fixed: imports recognise the columns *code*, *编码* and *代码* for the product code and *编码* for the SKU.
- API: see [the API reference](docs/api.en.md) - readiness rules and summaries, `GET /v1/quality/health`, `POST /v1/quality/fixes`, `GET /v1/inbox`, notifications, `POST /v1/orders/{id}/fulfillments/{fulfillmentId}/retry`, readiness filters on `GET /v1/products`, `shipmentFailed` on `GET /v1/orders`. Migration `0014_quality` adds four tables and runs on start.

## 2.7.3

- **Channel connector protocol v1 is frozen** (no longer experimental): the reference WooCommerce connector of 2.7.2 passed the acceptance checklist on a real store, including collections from the image without a mounted volume and idempotent replay. From now on v1 only gets backward-compatible additions (new optional fields, operations or capabilities); incompatible changes would come as protocol v2 at `/chp/v2`, with v1 kept. See [the connector guide](docs/connectors.md). No code changes.

## 2.7.2

Same changes as 2.7.1, which was tagged but never published: one of its new tests hung on Linux, so its release build did not finish.

- Fixed: when retrying a connector call after a 429 / 5xx, CatalogHound now reads the refused response first, so its connection is released.
- Tests: the state-file check test no longer uses a path under `/proc`, where creating directories hangs on Linux.

## 2.7.1

Fixes from running the reference connector against a real WooCommerce store (the protocol stays experimental until this release has passed that run):

- Fixed: the reference WooCommerce connector started from the image failed on collections (EACCES) because it wrote its state file into the read-only app directory, leaving the reserved root half created. The state now goes to the image's writable volume (`/data/connector/`) by default, and the connector checks at start that it can write it and exits with a clear message otherwise.
- Fixed: idempotency keys were not replayed - a write repeated with the same `Idempotency-Key` reached the platform again. Connectors built with `serveConnector()` now return the first result (also while the first call is still running; kept 24 hours; temporary and authentication failures are not replayed). CatalogHound now sends a new key per call, kept across that call's retries, so the same content written later (e.g. overwriting a channel-side change) is still a real write. The guide spells this out.
- Tests: retries on 5xx / 429 and no retry on a refused secret are covered.

## 2.7.0

- New (experimental): **Channel connector protocol v1** - platforms without a built-in adapter connect through a separate connector process over a versioned HTTP contract (`/chp/v1`), authenticated with a shared secret. CatalogHound keeps the sync engine (what to send, three-way conflicts, collection take-over and sync modes, booking, per-connection lock, retries); the connector only performs platform operations. See [the connector guide](docs/connectors.md) ([English](docs/connectors.en.md)): operations, error classes, idempotency keys, the three compliance rules and the acceptance checklist.
  - New channel platform **Connector**: enter the connector's address and secret; testing the connection reads what the connector can do, and the store then works like a built-in channel (products, stock, orders, shipments, collections - as declared).
  - Connectors report changes with `POST /v1/channels/connections/{id}/events` and an API token holding `sync.operate`; CatalogHound then pulls.
  - **Reference connector: WooCommerce** (`node dist/connectors/woocommerce.js`, in the image) - the built-in WooCommerce client served over the protocol, verified through the full sync path in tests; also the template for new connectors (`serveConnector()`). The protocol is frozen once the reference connector has run against a real store.
- Built-in Shopify, WooCommerce, file and manual channels are unchanged.

## 2.6.0

- New: **Purchasing** - where stock comes from: suppliers, purchase orders and deliveries. Documents only - no payables, payments, invoices or tax (unit costs are recorded on the order for later reporting).
  - **Suppliers**: contact details, purchasing currency, default lead time; archive instead of delete.
  - **Purchase orders**: lines of SKU × quantity × unit cost, a receiving warehouse and an expected date. Draft → ordered → partly received → received, or cancelled; every step audited.
  - **Stock through the ledger only**: placing the order records its quantities as *incoming* at the receiving warehouse; each delivery (per line, in parts) is a receipt that turns incoming into stock on hand; cancelling releases what has not arrived and keeps what did. A delivery cannot exceed what is still to arrive - change the order first. Changing an ordered quantity adjusts incoming by the difference and cannot go below what arrived.
  - New permissions `purchasing.read` and `purchasing.write`; on upgrade the editor gets both, the warehouse, sync operator and read-only roles get read. Warehouse staff can record deliveries with their `inventory.write`.
  - Console: a Purchasing page (purchase orders, suppliers) and a purchase order page with lines, delivery registration and delivery history.
- API: `/v1/suppliers`, `/v1/purchase-orders` - see [the API guide](docs/api.md); migration `0013_purchasing` runs on start.

## 2.5.0

- New: **Shipping** page - plan and ship parcels; all local, the orders in your stores are never changed.
  - **Warehouses**: each order line ships from one warehouse. For every line still to ship the console suggests the highest-priority warehouse that has enough stock; moving a line to another warehouse moves its stock reservation there (through the ledger). Lines are allocated whole.
  - **Shipment batches** (one batch = one parcel): lines of orders released by review, grouped by warehouse and by buyer and address. Several orders of the same buyer to the same address go into one batch; an order with lines in two warehouses ships in two batches. Shipping a batch records a shipment with the same tracking on each of its orders - store orders get it through the usual write-back (partial shipments), manual orders are shipped locally. A batch can be cancelled until it ships; its lines go back to the to-ship list.
  - **Gifts**: gift rules add a free item to new orders whose total is above an amount, or that contain certain SKUs. A gift reserves stock and ships with its order (in its batch, or when the order is fully shipped another way) and is released if the order is cancelled. Gifts stay in CatalogHound; the order in the store is not changed. Order pages list their gifts and each line's warehouse.
- Fix (2.4.0): a tracking file could not ship an order that holds the same SKU on two lines (common in order files): both rows went to the first line and the import failed with "listed twice". Quantities are now added up per SKU and spread over that SKU's lines. The check of a tracking file also runs exactly the validation of the import, so it can no longer report success for rows the import then rejects.
- Fix (2.3.0): after the CatalogHound Collections root category was deleted in WordPress, WordPress moved the collection sub-categories to the top level and CatalogHound created new ones beside them (with suffixed slugs), leaving the old ones as orphan categories still holding the products. Collection categories found outside the root are now moved back under it, keeping their id, slug and products. Stores already affected: delete the old top-level copies (the ones without the `-ch-collections` suffix) in WordPress.
- API: `/v1/shipping/*`, `/v1/gift-rules`, line and gift warehouse allocation; order lines gain `locationId`, order detail `gifts` - see [the API guide](docs/api.md); migration `0012_shipping` runs on start.

## 2.4.0

- New: **orders by file** - for marketplaces without a connector, phone and wholesale orders.
  - Import an orders sheet (.xlsx / .csv or pasted, mapped like any other import; Chinese marketplace and Shopify order-export headers are recognised). The orders land in a built-in **Manual / file orders** store and take the same path as orders pulled from Shopify or WooCommerce: stock is reserved, customers are merged and order review rules apply. Importing the same order number again is skipped, so a file can be re-imported safely.
  - Export the **orders to ship** (.xlsx or .csv): every line still to ship of orders released by review. Fill in the carrier and tracking number, then import the file back as **tracking numbers**: manual orders are marked shipped and their stock shipped; Shopify and WooCommerce orders get the tracking sent to the store, exactly as when shipping from the order page. Orders held or rejected in review cannot ship.
  - Manual orders can also be shipped from their order page.
- New: **roll back an import** - from the import's job: stock imports are reversed movement by movement through the ledger (history is kept, later movements stay intact), price imports put every price back, order imports cancel their orders (reserved stock is released; shipped units stay shipped), product imports archive the products they created (if never published). A batch can be rolled back once; checks (dry runs) and tracking imports cannot be rolled back.
- New: **export products in a platform's format** - Shopify product CSV or WooCommerce product CSV (variable products with their variations), with prices in a chosen currency and image links. Product exports can be limited to a collection, and the CatalogHound format can be limited to chosen columns.
- CSV files saved by Excel on Chinese Windows (GBK / GB18030) are read correctly; UTF-16 too. Imports take up to 100,000 rows (50 MB files).
- API: `entity` `orders` and `tracking` for imports, `shipments` for exports, `template` / `currency` / `columns` for product exports, `POST /v1/imports/{jobId}/rollback` - see [the API guide](docs/api.md); migration `0011_import_rollbacks` runs on start.

## 2.3.0

- New: **collections on WooCommerce**. WooCommerce has no collections, so CatalogHound keeps them as product categories under one top-level category it creates, **CatalogHound Collections** (slug `ch-collections`): each collection is a sub-category of it, and a product is in the collection when it carries that sub-category.
  - Every collection is sent as a member list on WooCommerce (Woo cannot evaluate rules), including rule collections: the library works out the members and keeps them up to date as products change. Product order and sort order are not synced (Woo keeps no order within a category); descriptions are sent as plain text.
  - Your own categories are never touched: adding a product to a collection keeps its other categories, product pushes never change categories, the category import skips the CatalogHound Collections subtree, and collection reads only look inside it.
  - Changes made to that subtree in WordPress are overwritten from the library (and logged). If the root category is deleted, it is created again and the collections with it; it is found again by its remembered id even if its slug was changed.
  - The WooCommerce connection guide explains the reserved category.
- Collections on platforms without a sort order or with text-only descriptions no longer show false differences for those fields.
- Note: built against WooCommerce REST API v3 and tested with an in-memory WooCommerce; please check it against your store.

## 2.2.0

- New: **file channel** - bring products, stock and prices in from any spreadsheet, for stores without a connector and for moving in from another system.
  - Upload an .xlsx or .csv file, or paste cells copied from Excel / Google Sheets. Your columns do not need to match ours: the header row is found (title rows above it are skipped) and columns are mapped automatically from their names - including Shopify's product export headers and common Chinese column names - and from what the cells look like. Uncertain guesses are marked for you to confirm.
  - Save a mapping as a named template ("Shopify export", "our ERP"); files with the same columns use it automatically next time.
  - Codes, SKUs and barcodes are always read as text, never as numbers, so leading zeros and long digit runs survive. Where Excel already stored a code as a number, the column is flagged before you import.
  - Check before saving: every row is reported as new, update, skipped or error, with the column at fault where known. Fix cells right on the page and check again, or download just the error rows (.xlsx with the problem cells in red and the reason in a last column). Import, then import again after fixing - rows already imported are not sent twice.
  - A raw Shopify product export imports with no manual column changes: option name/value pairs become variant options, "Default Title" placeholders are dropped, and variant prices come along (in the library default currency). Product imports now accept `price` and `compare_at_price`; product exports include them.
  - Stock imports still go through the ledger (a stock count by default); nothing changes quantities directly.
- New: exports as **Excel (.xlsx)** - an instructions sheet, notes on the column headers, codes stored as text, a currency dropdown for prices. The console exports .xlsx by default; the API keeps CSV as its default (`format: "xlsx"` to opt in). The plain `POST /v1/imports` endpoint also accepts .xlsx files.
- Fix: uploaded file names with non-Latin characters (e.g. Chinese) were stored garbled; they are now read as UTF-8 (media uploads included).
- API: new `/v1/imports/sessions/*` and `/v1/import-templates` endpoints - see [the API guide](docs/api.md); migration `0010_import_sessions` runs on start.

## 2.1.1

- Fix: the release smoke test piped the container log into `grep -q` under `pipefail`; when grep stopped at the first match, the still-writing log command was killed by SIGPIPE and the check failed although the expected line was there. The longer startup log of 2.1.0 made this happen every time. The log is now captured before it is searched. No application code changed.
- Note: the v2.1.0 tag produced no artifacts - its release workflow stopped at that smoke-test check - so the 2.1.0 changes below ship in this release.

## 2.1.0

- New: **order review** - a local gate between pulling an order and shipping it. Each new order is checked once, when it is first pulled, against review rules you enable; an order that hits a rule is held until someone approves it. With no rules enabled nothing is held, so upgrading changes nothing until you add rules. Orders that existed before the upgrade count as approved; orders that arrive already shipped or cancelled need no review.
  - Rule types (fixed types with parameters): order total above an amount (per currency); risk words in the recipient, address, buyer note or email; incomplete shipping address; duplicate order (same buyer, same items within a time window); SKU or stock problems (unknown SKU, stock not booked, oversold); always review chosen stores, customers or customer tags.
  - Review only gates shipping: stock is still reserved when the order is pulled, exactly as before, and the order in the store is never changed. Rejecting records the reason on the order; cancel the order in the store and its stock is released when the cancellation is pulled. A rejected order can still be approved later.
  - Held and rejected orders cannot be sent for fulfillment (the API answers 422 with the review status).
  - Console: a new Order review page (held orders grouped by reason, approve or reject in bulk, rules editor); orders show their review status, reasons, the buyer's note and a timeline of review decisions.
  - New permission `orders.review` (granted to the sync operator role on upgrade; admins have it).
- Orders now keep the buyer's order note from Shopify (`note`) and WooCommerce (`customer_note`).
- API: new `/v1/order-review/*` endpoints; orders gain `reviewStatus`, `reviewReasons`, `reviewedAt`, `reviewedBy`, `note`, and the detail a `timeline` - see [the API guide](docs/api.md); migration `0009_order_review` runs on start.

## 2.0.0

- New: **collections** - merchandising groups defined once in the library and synced to your stores. A product can be in any number of collections; categories stay separate (a rule may refer to a category, but a collection never enters the category tree).
  - Membership is a manual list (with its own order) or rules - never both. Rules are a flat list matched by all or any condition: product name, brand, category (exactly, or including sub-categories), price, compare-at price, available stock (summed over all locations) and on sale. Prices are compared in the library default currency. Switching between a list and rules is an explicit, audited conversion (rules -> list keeps the current result).
  - Rules are evaluated live in the database, so the editor's preview, the member list and what is synced always agree.
  - New console pages: Collections (list, edit with live rule preview, per-store status); store pages gain a Collections section to push collections and to find and take over store collections.
  - New permissions `collections.read` and `collections.write`. On upgrade they are added to the preset roles (editor: both; sync operator and read only: read), keeping any edits you made to those roles.
- New: collections on **Shopify** (API 2026-10 flexible collections, verified on a real store). Each store collection shows one of three sync modes, with the reason: *rules synced* (Shopify evaluates our rules: name, brand, price, compare-at price, and stock on single-location stores), *members synced* (the library sends the member list - for manual lists and for rules Shopify cannot evaluate, such as library categories, on sale, or stock across several locations) or *not synced*.
  - Only collections you choose are synced: start syncing a library collection to a store, or take a store collection over. Store collections you have not taken over are never read or written.
  - Taking over copies the store collection into the library as it is and records it as the agreed state, so it opens no conflicts and changes nothing in the store. Store conditions the library cannot hold (for example product tags, which the library does not have yet) make it a manual list of its current members.
  - The library is authoritative, as for products: a change made only in the store is overwritten and logged; the same field changed on both sides becomes a conflict in the existing conflict queue. Members of a store collection that are not linked to library products are left alone.
  - Archiving a library collection never deletes the store collection; deleting it from a store is a separate, explicit action (`channels.manage`).
  - Collections created on Shopify are unpublished until you publish them in Shopify admin. Collection images are sent from the library (store-side image changes are overwritten, not compared).
- WooCommerce collections are not part of this release (planned for 2.3).
- API: new `/v1/collections` endpoints and collection sync endpoints - see [the API guide](docs/api.md); migration `0008_collections` runs on start.

## 1.4.1

- Fix: the release smoke test expected the API documentation endpoints to answer anonymous requests with 200; since 1.4.0 they require sign-in by default, so the smoke test now asserts the new contract (anonymous 401, signed-in 200). No application code changed.
- Note: the v1.4.0 tag produced no artifacts - its release workflow stopped at the stale smoke-test assertion - so the 1.4.0 changes below ship in this release instead.

## 1.4.0

- Security: `GET /v1/settings` no longer hands the full settings to every signed-in caller. The full settings (including the global two-factor policy) now require the `settings.manage` permission; other authenticated callers - API tokens included - receive only the display subset (time zone, default currency, completeness threshold).
- Security: `GET /v1/stats` and the dashboard now enforce the same permission: a caller without it gets 403 from both, instead of full statistics from one and an empty object from the other.
- Security: files produced by export jobs can be downloaded only by the user who created the job or by an administrator; other operators no longer receive other users' export files.
- OpenAPI accuracy: nullable string fields were systematically described as `{"type":"object"}` in `/v1/openapi.json` (the sync-settings currency was one visible case); they are now emitted as strings with `nullable: true`. Response schemas are declared for the main resources, the bearer scheme no longer claims JWT (API tokens are opaque `chk_...` strings), and the documentation endpoints (`/v1/openapi.json`, Swagger UI) require sign-in by default - set `API_DOCS_PUBLIC=true` to serve them without authentication.
- Malformed JSON request bodies are rejected with 400 and a clean `invalid_json` error instead of a 422 validation error naming parser fragments; validation errors now consistently carry `details` (for example, unknown role ids on user create/update).
- Breaking: list endpoints speak one language. Categories, locations, attributes and channel connections now return the standard paginated envelope (`data`, `page`, `pageSize`, `total`) with `page` / `pageSize` / `sort` parameters, like products and orders; small reference lists (roles, permissions, platforms, webhook topics and subscriptions, API tokens) stay bare arrays. Unknown query parameters are handled consistently within each family.
- Scalar fields accept either of their two JSON spellings consistently: a price amount may be given as a string or a number, and a movement quantity as a number or an integer string.
- Under the hood: this release is the API hardening batch rebased onto the v1.3.1 import completion work.

## 1.3.1

- Shopify product pulls no longer compose one nested GraphQL query: variant media and inventory levels sat under the `variants(first: 250)` connection, the requested sizes multiplied, and the query cost 2048 against Shopify's 1000 single-query cap, failing product pulls on real stores (mock-based tests cannot see query cost). Variant images now come from the variant's scalar image field, and product media plus per-location stock are fetched through separate flat `nodes(ids:)` queries and merged before mapping - every query measures in the low hundreds at most.
- Linking an existing store now backfills the category and the images for already-linked products that have none in the library yet; previously only newly imported products received them, so products linked before 1.3.0 kept an empty category and no images.

## 1.3.0

- Channel imports now bring product images with them: images are downloaded into the media library in channel order (first image primary, variant assignments kept where the channel provides them), deduplicated by content, and a failed download is logged and skipped instead of failing the import.
- Channel imports now set the product category: Shopify's taxonomy category path (falling back to the product type) and WooCommerce's category chain are mapped onto the library's category tree, find-or-created by name path. Collections are never used as categories.
- Importing or linking a product now seeds its opening stock: the channel quantity at each mapped location is received into the library (reason "import") wherever the library has no on-hand history of its own yet, so seeded items are managed normally from then on - the inventory-push guard lifts and order shipments can book their ship movements. Locations without an unambiguous mapping are not seeded.

## 1.2.3

- Inventory push guard narrowed: an item linked or imported from a channel stays protected until the library holds on-hand stock knowledge of its own - only movements that set or correct on-hand (receive, adjust, count, transfer) lift the protection. Order-lifecycle movements (commit, release, ship) no longer lift it, so an imported item that has merely sold on the channel is no longer pushed as zero.

## 1.2.2

- Inventory push no longer wipes channel stock for items that were linked or imported from a channel and have never had a stock movement in the library: those items are skipped (and the skip is logged with their SKUs) until their first movement. Items that were stocked and sold out still push their zero.
- Signed media URLs now carry the original file name (`/v1/media/:id/public/<filename>`, covered by the signature), so WooCommerce / WordPress accepts pushed product images instead of rejecting the extensionless URL. URLs signed before this change keep working until they expire.

## 1.2.1

- Import uploads and export files are deleted `JOB_FILE_RETENTION_DAYS` (default 30) days after their job finishes, so the files volume no longer grows forever; job records are kept. `0` keeps them.
- Docs: the password rule (example value, username, common words) is described where the first admin is explained.

## 1.2.0

- Signed-in devices: the user menu lists where your account is signed in (browser, system, IP, last active) and signs out one or all other sessions. API: `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions[/:id]`; audited as `user.sessions_revoked`.

## 1.1.1

- Weak first-admin passwords are caught: the example value `ChangeMe12345`, passwords containing the username, common words such as "password", or too few different characters. The admin is still created, the log warns, and the first sign-in must set a new password. The same rule now applies to every new password (existing passwords keep working).
- Sign-in rate limit is stored in the database: it holds across several api instances and restarts. New `node dist/cli.js unlock <username>`; resetting a password also unlocks.
- `Idempotency-Key` on uploads (media, CSV imports) now covers the file itself: retrying the same file replays the first response, a different file with the same key is rejected.
- Release notes come from this changelog.

## 1.1.0

- Your own domain with automatic HTTPS: `docker-compose.caddy.yml` overlay (set `DOMAIN` in `.env`), nginx example, `TRUST_PROXY` for real client IPs.
- Two-factor sign-in with an authenticator app (TOTP): Settings → Security → off / optional / required for everyone. No recovery codes: an administrator resets a lost phone on the Users page, or `node dist/cli.js reset-2fa <username>`.
- Backups: `scripts/backup.sh` / `scripts/restore.sh` (database, media, exports), attached to each release.
- Admin recovery CLI: `users`, `reset-password <username> [--activate]`, `reset-2fa <username>`.
- Security headers: CSP, HSTS (over HTTPS only), frame and sniffing protection; uploaded files are served sandboxed.
- Rich text product descriptions with an HTML mode; descriptions the editor cannot keep open as HTML.
- Smaller console bundle; releases are smoke-tested against the real image before publishing.
- Image tags now include the major version (`1`); the default compose file follows every 1.x.

**Upgrading from 1.0.x:** the 1.0.x compose file follows the `1.0` image tag. Download the new `docker-compose.yml` from this release (or set `CATALOGHOUND_VERSION=1` in `.env`), then `docker compose pull && docker compose up -d`.

## 1.0.2

Not published (the release failed in tests); its fixes ship in 1.1.0:
the first admin is created as `admin` when `ADMIN_USERNAME` is unset, and a shipment write-back race is fixed.

## 1.0.1

- Install from the published image (compose file and env template attached to the release).
- Warning while `SECRET_KEY` is still the example value; forced password change enforced by the API.
- Upgrade documentation; shipment race fix.

## 1.0.0

First release: product library, inventory and pricing, Shopify / WooCommerce sync, order aggregation, customers, fulfillment write-back, outbound webhooks, dashboard.
