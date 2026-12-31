# pckt.sh — StockX market data (replaces KicksDB)

pckt.sh is the successor of KicksDB (same team). Our account is on the Scale plan. The
API is credit-based: cached catalog reads cost 0.4 credit, change-feed pages and live
StockX calls 1 credit. Base URL `https://api.pckt.sh`, header `Authorization: Bearer`.

## Switch

| Env | Meaning |
| --- | --- |
| `STX_DATA_SOURCE=pckt` | serve StockX data from pckt.sh. Anything else keeps the legacy KicksDB client (`legacy/kickdb/`). |
| `PCKT_API_KEY` | key (never log it). |
| `PCKT_MARKET` | market of the cached catalog, default `CH` (prices in CHF). |
| `PCKT_RPS` | request pacing per second, default 4 (Scale allows 25). |

## What reads what

- **Products** (`/v1/catalog/stockx/product?id|slug&market`): full product with sizes,
  barcodes, images and per-lane prices. Used for imports/creations and by the hourly
  product-change poll. `pckt/fetch.ts`.
- **Prices** (`/v1/catalog/stockx/prices?ids=…≤20&market`): per-variant lanes
  `STANDARD`, `EXPRESS_SHIPPED`, `EXPRESS_EXPEDITED` (`asks`, `bids`, `lowest_ask`,
  `highest_bid`, `updated_at`). 20 products per call. `pckt/ingest.ts
  ingestPcktPricesForProducts`, also behind `refreshStxProductsByKickdbProductIds`
  (Galaxus ops refresh) via `pckt/refresh.ts`.
- **Change feed** (`/v1/changes?source=DATA_FEED_SOURCE_STOCKX_PRICE&market=CH`,
  `…_PRODUCT`): ids changed since a cursor. pckt refreshes CH prices in waves every
  ~2 h. `pckt/changes.ts`.
- **KDB bridge** (`/v1/kdb/stockx/*`): KicksDB-compatible JSON, used only by the
  Python creator (`portable_product_upsert`) and `searchStockxProducts` until they
  move to the snapshot. Deprecated upstream.

## Data flow

```
pckt catalog ──► StockxProductSnapshot (pckt/snapshot.ts, normalized, lanes lower-case)
                    │
                    ▼ toCompatProductPayload (pckt/compat.ts)
             KicksDB-shaped JSON (the shape stored in KickDBProduct.rawJson)
                    │
                    ▼ upsertKickdbProductPayload (galaxus/kickdb/ingest.ts)
   KickDBProduct / KickDBVariant / SupplierVariant (stx_*) / VariantMapping / feed push
```

The compat payload is ours (we own the renderer, tested against a recorded `/v1/kdb`
response in `pckt/compat.test.ts`), so every existing consumer — Python creator,
lane selectors in `galaxus/stx/offerSelection.ts`, image resolver — keeps working.
New code should read the snapshot, not the compat JSON.

## Worker `worker-pckt-changes` (`scripts/workers/pcktChangesWorker.ts`)

Single entry point for StockX market data. Every `PCKT_POLL_SEC` (120 s):

1. price changes since the last cursor → products we know → lanes refreshed 20 per call,
   newest changes first, at most `PCKT_PRICE_MAX_PER_TICK` (1 000) products per tick; what
   does not fit stays in the checkpoint `priceBacklog` (≤ `PCKT_PRICE_BACKLOG_MAX`, 100 000)
   and is taken on the next ticks (before 2026-12-10 it was dropped);
2. every hour: product changes → full refetch of known products (cap 500);
3. continuous sweep (a new pass `PCKT_SWEEP_EVERY_HOURS`, 0.25 h, after the last one): every
   product we sell whose last fetch is older than `PCKT_SWEEP_MAX_AGE_HOURS` (24 h), oldest
   first, `PCKT_SWEEP_PER_TICK` (2 000) per tick. **This is also the existence check**: the
   change feed only carries NEW/UPDATE, never a delisting; absent from `/prices` → full
   fetch → 404 → `notFound`, stock 0 on Shopify and Galaxus. A full pass over ~215k
   products costs ≈ 4 300 credits (it was 6 h until 2026-12-28: up to 4 passes a day, about
   half of all credits, for 1 changed product out of 6 000 measured).

A product whose asks (per size: summary ask, ask count, each lane's ask and count) did not
move is only stamped (`lastFetchedAt`, one bulk UPDATE per 20) instead of rewritten
(`PCKT_SKIP_UNCHANGED=0` turns this off). Measured 2026-12-10 before the change: 39 % of the
215k sellable products fetched in the last 24 h; of 200 listed on Galaxus and older than
24 h, 191 had moved, 6 % of sizes up > 5 %.

Products are written `PCKT_INGEST_CONCURRENCY` (8) at a time: one product costs ~10 DB
round trips (≈2 s through the Supabase pooler) but ~0.2 s of execution. A product
`/prices` does not return is fetched in full, so a delisted id is flagged `notFound`
and leaves the sweep.

Checkpoint `.data/pckt-changes.json` (cursors, `lastOkAt`, `creditsRemaining`,
`lastError`) is written when a tick ends; `.data/pckt-heartbeat.json` (`at`, `phase`,
`tickStartedAt`, `progress`) at most once a minute while a tick runs. Both are read by
`scripts/price-freshness-watchdog.ts`, which mails when the worker has not completed a
pass for 20 min (`pckt-slow` when the heartbeat is fresh: a tick is crawling over a slow
DB; `pckt-worker` when it is silent) or credits fall under `PCKT_CREDITS_ALERT_BELOW`
(20 000). Each watchdog check is isolated: a statement timeout on one becomes a
`watchdog-<check>` problem, the others still report. Shopify follows through
`scripts/shopify-price-publish-cron.sh`, Galaxus through the feed push scheduled by
the ingest. When `STX_DATA_SOURCE=pckt`, `worker-shopify-stx-price-sync` idles.

The worker itself pushes to the phone (ntfy, once a day at most) when the balance is under
`PCKT_CREDITS_ALERT_BELOW` (60 000 in the worker); the watchdog cron is paused since 2026-12-07.

Budget: ≈ 6 000 credits/day (feed polls ≈ 800, price batches ≈ 1 600, sweep ≈ 1 200
to 2 800, product refetches ≈ 400) ≈ 180 000/month on the 600 000 Scale allowance.

Galaxus cadence: every `PCKT_FEED_FLUSH_SEC` (600) the refreshed keys are patched into the
feed snapshot (`galaxus/ops/stxRefreshFeedPush.ts`), and one stock-price export + SFTP goes
out at most every `GALAXUS_STX_PUSH_MIN_INTERVAL_MIN` (120; 0 = every flush, the old
behaviour that made 36 full exports a day) via `galaxus/ops/stxFeedPushDecision.ts`. A wave
patched inside the interval is pushed when the slot opens.

## No double calls

pckt's cache changes only in waves and the feed names every product of a wave, so
re-fetching a product between waves returns identical data. Rules:

- `refreshStxProductsByKickdbProductIds` (Galaxus hot sellers, order pipeline) skips
  products fetched within `PCKT_REFETCH_MIN_AGE_HOURS` (2 h).
- The Galaxus `ops-stx-refresh` shard no longer walks the catalogue product by product:
  in pckt mode it refreshes only products no wave touched for `PCKT_STALE_REFRESH_HOURS`
  (20 h), stalest first, 20 per call.
- `worker-shopify-stx-price-sync` idles. The Python sweeper cron is disabled.
- Every process logs `[pckt] metrics` (requests, credits) every 10 min of activity.

Shopify and Galaxus both read the DB; neither triggers a pckt call.

## GOAT next to StockX (2026-12-28)

GOAT is one more `standard` offer on a StockX size: same page, same barcode, same Galaxus record. It is used when it
costs at least 12 % less than every StockX lane, all costs in, or when StockX has nobody selling the size.

- **Row** (`pckt/goatLane.ts`): in `KickDBProduct.rawJson` the size's `standard` row becomes the GOAT offer, marked
  `source: "goat"`; its `price` is the StockX ask that would cost us the same, so Galaxus, Shopify and the page creator
  price it with no change. The StockX row is kept inside (`stockx`) and comes back when GOAT leaves.
  Cost: `goatAllInChf`, (ask + 50 USD) in CHF + 8.1 % + 20 CHF.
- **Link** (`pckt/goatLink.ts`): same style id only (1,046 of 1,046 right on 2026-12-28), women's sizes only on a women's
  GOAT product. Refused: sets, packs, special boxes, widths one name says and not the other, shoes of brands GOAT lists in
  British or Italian sizes (Prada, Gucci, Dr. Martens…), a size listed twice, a price under 35 % or over 250 % of the model's middle price.
- **Asks** (`pckt/goatPrices.ts`, table `GoatProductLink`): GOAT's daily Hong Kong and American lists give the Swiss price
  (2 % too high in the middle, 1 % of sizes more than 3 % too low), GOAT itself for the models we really sell. An ask older
  than 36 h is no offer: a stopped worker brings StockX prices back with the daily sweep. `inUse` = the sizes on sale from GOAT and what
  StockX alone would give.
- **Worker** `worker-goat-prices` (`scripts/workers/goatPricesWorker.ts`): links `GOAT_LINK_PER_HOUR` (10 000) products an
  hour, reads the sizes on sale once a day after 06:00 UTC and the rest every third day, and reprices a few minutes later the
  products whose GOAT asks moved (1 % or more). StockX moves go through `worker-pckt-changes`, which applies the GOAT offers too. Waits under `GOAT_MIN_CREDITS` (40 000). About 5 000 credits a day.
- **A sale at a GOAT price** is bought on GOAT by a person: « À acheter » shows « À acheter sur GOAT ≈ 188 CHF · US 12 » with the page, and the phone rings once
  per pair, 08:00–22:00 (`lib/orderbook/goatSale.ts`, `goatOrderAlert.ts`; `GOAT_ORDER_ALERT=0` stops the phone). Both work with the buyer off.
- **StockX alone**: code that pays StockX or prices our own pairs must not see GOAT: `fetchStockxProductByIdOrSlugRaw`,
  `stockxRowAlone`, `atStockxPrice`. Code that writes prices or stock uses `fetchListedProductRaw`.
- `GOAT_OFFERS=0` takes GOAT out everywhere (prices go back at the next read), `GOAT_OFFER_MIN_SAVING_PCT` moves the 12 %.

## Lanes and buying

Never sum lanes. `standard` feeds the standard buy price. Express is per channel
(`galaxus/stx/offerSelection.ts`, decision 2026-12-07):

- **Shopify** (`expressBuyPrice`, `custom.express_price`, Python creator): only
  `express_expedited` (StockX: "Xpress ships and is pre-verified by StockX"; decision
  2026-12-11). `express_shipped` (checkout `EXPRESS_STANDARD`) can ship directly from a
  seller, never promised as express to a web customer. Env `STX_EXPRESS_LANES`.
- **Galaxus** (active lane → `price` / `stock` / `deliveryType`, direct-delivery offers):
  every express lane, `express_expedited` included; at equal price the shipped lane wins.
  Env `STX_GALAXUS_EXPRESS_LANES`.
- Shopify **stock** counts asks on buyable lanes only (`isStxBuyableLaneType`: standard +
  the three express lanes); `EXPRESS_NEXTDAY` and unknown lanes are never stock anywhere.

`STX_EXPRESS_MIN_ASKS` (default 1) applies to both. A lane counts only with `price > 0`
and `asks ≥ min`. Check `market` and `updated_at` before publishing an express offer.

Shopify prices: `scripts/reprice-shopify-fast.ts` is the only writer of price,
compare-at, `custom.express_price` and `custom.express_available` on existing variants
(`SHOPIFY_PRICE_OWNER=ts`, default in the Python consumer). The Python consumer keeps
stock, cost, barcodes, new sizes and images.

## Live reads (buyer only)

`/v1/stockx/subtotal?id=<product>&country_code=CH&currency_code=CHF` (1 credit) returns, for
every size, the delivery methods a Swiss buyer sees at checkout with their all-in `subTotal`
(`STANDARD`, `EXPRESS_STANDARD` = Xpress/shipped, `EXPRESS_EXPEDITED`). A size with no method
has no ask. The StockX buyer reads it before opening a browser and checks the page total
against it before Place Order (`lib/stockxAutoCheckout/liveQuote.ts`, docs/STOCKX-BUYER.md).
Observed: live totals sit ~1 % under our DB lane estimates. `/v1/stockx/asks` (price levels
with ask counts) exists but is not used. GOAT watch reads `/v1/catalog/goat/search` +
`/v1/catalog/goat/product` (0.4 credit each, market US).

## Probes

- `npx tsx scripts/pckt-probe.ts` — product, prices, kdb bridge, live asks on one product.
- `npx tsx scripts/pckt-probe-feed.ts` — change-feed pages and cursor behaviour.

Both print masked keys only.
