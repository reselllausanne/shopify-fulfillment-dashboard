# StockX buyer (Shopify + Galaxus)

One worker, one lock, one Chrome at a time. Buys open Shopify lines and Galaxus units on
StockX without AI in the loop. Code: `lib/stockxBuyer/`, CLI: `scripts/stockx-buyer.ts`,
MCP: `scripts/stockx-buyer-mcp.ts`.

## Cycle

1. Rebuy sweep (every 15 min): cancelled StockX orders whose Shopify order is alive.
   Rebought only if the pair is still buyable. Sold out / over margin / excluded → skipped.
2. Shopify: Express and rebuys always first. A standard line runs only when no Galaxus pair
   waiting for a buy is older. Batches of 5 on one browser session.
3. Galaxus (direct delivery + warehouse): oldest first, up to the order date of the oldest
   standard Shopify line still waiting (line overrides, line caps and refund releases always pass).
   Net effect: Express every cycle, then the oldest order of either channel.
4. Per pair: ledger block check → GOAT watch → buy → classify → ledger + learning.

## Dedupe layers (a pair is never bought twice)

| Layer | Where |
| --- | --- |
| Ledger (`ledger.jsonl`), keyed `shopify:<lineItemId>` / `galaxus:<lineId>:<unit>` | `policy.ts` `stateBlocks` |
| `OrderMatch` by line item (cancelled matches excluded, rebuy owns them) | `shopifyQueue.ts`, `shopifyBatchBuy.ts` |
| `GalaxusStockxMatch` / `GalaxusExternalBuy` per unit | `buildNightQueue` |
| Prebuy: Gmail receipts (StockX **and GOAT**) + StockX buying list + unlinked match | `prebuyDedupe.ts` |
| In-flight marker: `attempt` with no result on restart → buying list check, then `needs_review` | `supervisor.ts` |
| Paid without order number → halt, never retry blind | `policy.ts`, night buyer |
| Claim of the GOAT buyer, read right after our own `attempt` | `lib/goat/claims.ts` |
| Single instance lock (`night-buyer.lock`), one Chrome per profile | `galaxusNightBuyer.ts` |
| Rebuy of a cancelled buy: prebuy check still runs, minus the cancelled order's own receipt / history row (`rebuyOf`); a purchase made after the cancellation blocks; nothing is auto-linked over the cancelled match | `prebuyDedupe.ts` `filterRebuyHits`, `stockxCheckout.ts` |

Rebuy keys carry the cancelled StockX order number (`shopify:<line>:rebuy:<match8>:<number>`,
`rebuyJobKey`): a second cancellation of the same line is a new key, so it is rebought instead of
hitting the first rebuy's `bought` state for ever.

Quantity > 1 on a Shopify line: one `OrderMatch` per line item, so the buyer buys one unit. Each
extra unit gets a `BuyerLineVerdict` (`needs_review` / `qty_gt_1`, key `shopify:<line>:u<n>`) so the
ops console shows « 2 unités commandées, 1 achetée ». Lines cached before this field existed count
as 1 unit.

## Orders delivered abroad

Only orders delivered in Switzerland or Liechtenstein are bought automatically (Théo, 2026-12-22: each EU
order is handled by hand). Any other country gets a `needs_review` / `abroad_by_hand` verdict (ops console)
and one phone alert. To buy one: `scripts/stockx-buyer.ts … --orders=#8231`, a run on named orders skips this
check. The rebuy sweep of a cancelled purchase is unchanged. Code: `shopifyQueue.ts` `shipsOutsideAutoBuy`.

## Live gate (pckt, before any browser)

Before a pair reaches Chrome the supervisor reads the real StockX checkout totals for its exact
size through pckt `/v1/stockx/subtotal` (`country_code=CH`, `currency_code=CHF`, 1 credit per
product, cached 4 min in-process): one all-in per lane, the same numbers the lane cards show.
`lib/stockxAutoCheckout/liveQuote.ts`.

- No delivery method at that size → `no_sellers` verdict, no browser.
- Cheapest allowed lane above the accepted loss (`STOCKX_MAX_LOSS_PCT`, +2 % tolerance) or above
  the cap → `too_expensive`, no browser.
- Customer Express with Standard-only sellers → still goes to the page (ops mail as before).
- Otherwise the quote travels with the pair: before Place Order the page total must stay within
  ±8 % / 8 CHF of the live lane total, else `price_moved` (retry with a fresh quote). A lane-card
  misparse can no longer pay a wrong number.
- pckt unavailable → the pair goes to the page as before (`liveGateUnavailable` counter).

`STOCKX_BUYER_LIVE_GATE=0` disables it. Counters `liveGatePass` / `liveGateRefused` /
`liveGateUnavailable` are in `status.json`.

## GOAT before StockX is paid

This buyer never buys on GOAT; the GOAT buyer does when it is on (`docs/GOAT-BUYER.md`), and this one lets go of any pair the
other has claimed (`takenByGoat`).

Before each buy the pair is looked up on GOAT: product by style id (pckt catalogue), then GOAT itself for a delivery to
Switzerland. All-in = `(ask + GOAT_SHIP_USD) * GOAT_USD_CHF * (1 + GOAT_IMPORT_VAT) + GOAT_IMPORT_FEE_CHF` (50 USD, rate
of the day, 8.1 %, 20 CHF). StockX's side is the live checkout total.

- **By hand** (`goat_cheaper`, `goatPlan`): the size is on sale at a GOAT price (`pckt/README.md`), GOAT is at least 12 %
  and 15 CHF cheaper, and StockX would leave under 5 % of the sale. Not bought on StockX: the pair waits in « À acheter »
  with its GOAT link, up to 48 h; then StockX is accepted within the usual loss rule. Never for express, a cancelled pair
  bought again, or an order older than 72 h.
- **Pause**: GOAT cheaper by `GOAT_MIN_SAVING_CHF` (30) and `GOAT_MIN_SAVING_PCT` (12 %) but StockX still pays: Slack alert,
  `GOAT_HOLD_MINUTES` (30), then StockX. `buyer_hold` blocks it for good.

A line cap or a line override buys on StockX anyway.

## Failure learning

Every non-bought outcome is stored with a normalised signature (`learnings.jsonl`). `PLAYBOOK` in
`learnings.ts` maps known signatures to a remedy (halt, rotate session, reload page, park for
review). Unknown signatures seen 3 times raise a Slack alert. `buyer_learnings` shows the table.

## Outcomes

`bought` `done` `held` `too_expensive` (90 min) `no_sellers` (90 min) `not_stockx` (12 h)
`needs_review` (3 h) `retry` (30 s → 15 min backoff, 6 tries) `parked` (15 min).

## Run

```bash
npx tsx scripts/stockx-buyer.ts once --dry --orders=#7661     # lane check only (Shopify only: --orders never runs a Galaxus phase)
npx tsx scripts/stockx-buyer.ts run --force                   # supervisor loop (new session: spend counter restarts at 0)
npx tsx scripts/stockx-buyer.ts status | queue | report | learnings
npx tsx scripts/stockx-buyer.ts hold "#7707" "buy on GOAT"
npx tsx scripts/stockx-buyer.ts halt "why" | resume | stop
```

State lives in `.data/stockx-buyer/` (`buyer.on`, `buyer.halt`, `ledger.jsonl`, `status.json`,
`report.md`, `learnings.jsonl`).

## On, off, paused

- **`buyer.on` is a person's switch.** `stockx-buyer.ts start` / `stop [why]`; `stop` leaves `buyer.off.json` (when, why)
  and the buyer stays off until `start`. No machine writes or removes it. The loop of `docker-entrypoint.sh` always runs:
  the switch alone is enough, no `run --force` needed.
- **`buyer.pause` is a machine's.** The buyer steps aside while the file exists and is younger than 45 min, then comes back
  by itself, whatever happened to the machine that wrote it.
- **StockX session:** `scripts/stockx-selfheal.sh` runs on the host (`deploy/systemd/stockx-selfheal.service`, enabled at
  boot). Every 20 min: under 3 h of token, a real renewal (the old `token` cookie is left out, else StockX gives the same
  one back until it is dead). Login asked → autonomous login, the buyer keeps buying on the old token and is paused only
  for the swap. Test: `bash scripts/stockx-selfheal.test.sh` (Linux).
- **The phone rings** (`aliveWatch.ts`, ops background worker, every 5 min) when the switch is off and nobody asked, when
  there is no sign of life for 20 min, when a pause lasts over an hour, or 12 h after a stop by hand.

## MCP

```json
{
  "mcpServers": {
    "stockx-buyer": {
      "command": "ssh",
      "args": ["resell-vps", "docker exec -i resell-web-1 npx tsx scripts/stockx-buyer-mcp.ts"]
    }
  }
}
```

Tools: `buyer_status` `buyer_queue` `buyer_report` `buyer_learnings` `buyer_explain`
`buyer_order_links` `buyer_start` `buyer_stop` `buyer_halt` `buyer_resume` `buyer_hold`
`buyer_release` `buyer_goat_check` `buyer_run_once` `buyer_chrome_hygiene`.

## Env

Runtime config lives in `.data/stockx-buyer/buyer.env` (sourced by the entrypoint loop before
each `run`; read at process start only, so `stop` + `start` after editing it).

`STOCKX_BUYER_SHOPIFY` (1) · `STOCKX_BUYER_GALAXUS` (1) · `STOCKX_BUYER_REBUY` (1) ·
`STOCKX_BUYER_DRY=1` (no Place Order on either phase) ·
`STOCKX_BUYER_SHOPIFY_SINCE` (unset = rolling `STOCKX_BUYER_SHOPIFY_LOOKBACK_DAYS`, 45) ·
`STOCKX_BUYER_SHOPIFY_SKIP_ORDERS` (`#7780,#7821`) · `STOCKX_BUYER_SHOPIFY_ACCOUNT` (`default` | `galaxus`) ·
`STOCKX_BUYER_GALAXUS_SINCE` (2026-10-22) · `STOCKX_BUYER_GALAXUS_UNTIL` · `STOCKX_BUYER_GALAXUS_DELAY_DAYS` (2) ·
`STOCKX_BUYER_GALAXUS_SKIP_ORDERS` · `STOCKX_BUYER_GALAXUS_PER_CYCLE` (40 browser tries per cycle) ·
`STOCKX_BUYER_BATCH` (5) · `STOCKX_BUYER_MAX_TRIES` (6) ·
`STOCKX_BUYER_SPEND_CAP_CHF` (session cap: counted from `start`/`run --force`, persisted in
`session-spend.json`; when hit the buyer halts, `resume` alone re-halts: raise the cap in
`buyer.env` then `stop` + `start`) ·
`STOCKX_BUYER_LIVE_GATE` (1) · `STOCKX_BUYER_GOAT_WATCH` (1) ·
`GOAT_USD_CHF` `GOAT_SHIP_USD` `GOAT_IMPORT_VAT` `GOAT_IMPORT_FEE_CHF` `GOAT_MIN_SAVING_CHF` `GOAT_MIN_SAVING_PCT` `GOAT_HOLD_MINUTES`.

Data files next to `buyer.env`: `line-overrides.json` (forced Galaxus lines, the only way
warehouse lines get bought: `lineId`, `capChf`, `maxUnits`), `line-caps.json` (cap per Galaxus
order id), `until-include.txt` (orders allowed past `UNTIL`), `stockx-never-buy.json`.

**What the phone says** (`troubleWatch.ts`, one voice for every pair not bought):

- a pair that a person must handle rings once, the day it happens, with its reason in words and what to do: too expensive
  (sale, price seen), no seller, by hand, forgotten;
- **every morning from 08:00, the whole list again**, until each pair is bought, refunded or closed. A message missed or not
  understood comes back the next day. Orders older than 45 days and lots of 4 pieces and more are only counted. The touch opens « À acheter »;
- « Trouvée dans une autre boutique » only for the same barcode (`lib/unbuyableRefund/elsewhere.ts`).

The separate alerts (stuck, review, late Express, supplier refund, morning report) are gone: they said the same thing in five ways.

ntfy pushes dedupe per key for 24 h (`lib/notify/ntfy.ts`), never forever.

Proxy env stays as before: `STOCKX_PROXY_PIN=1 STOCKX_BROWSER_PROXY_MODE=on_fail DISPLAY=:99`.

## Purchases outside the supervisor

`POST /api/admin/stockx-checkout` (admin UI, host crons `shopify-express-daily-buy-cron.sh` 09:15 and
`shopify-cashflow-lag-buy-cron.sh` 10:00) places orders with the same Chrome profiles but outside the
supervisor's session: no spend cap, no halt. `lib/stockxBuyer/liveBuyGuard.ts` runs before every live
action there (`confirm`, `auto_one`, `auto_easy_email_rest`, `shopify_batch_buy`, `express_daily_buy`;
dry runs pass) and answers `409 { blockedBy }` when `buyer.halt` exists, the card alert is active, the
night-buyer halt file exists, or the supervisor heartbeat is under 5 min. `force: true` from a signed-in
admin skips only the heartbeat check; the crons (localhost) cannot force. `STOCKX_LIVE_BUY_GUARD=0`
disables the guard.

Shared spend cap: every purchase these actions place is appended to
`.data/stockx-buyer/external-spend.jsonl` (`lib/stockxBuyer/externalSpend.ts`). The supervisor adds the
external spend since its session began (`session-spend.json.since`) to its own counter before each cap
check (`noteSpend`, `capAlreadyHit`, batch `shouldStop`) and shows it as `externalChf` in `status.json`.
While a session is alive the guard refuses a purchase once supervisor + external spend reaches
`spendCapChf` (`blockedBy: spend_cap`, no force). A stale status from a finished session never blocks.

## Verdicts in the database (`BuyerLineVerdict`)

Every decision is appended to `BuyerLineVerdict` (`lib/stockxBuyer/verdictStore.ts`), the
single source the ops console reads to explain *why* a line is not bought and at *what live
price* (`docs/OPS-CONSOLE-SPEC.md` §0.10 B). The `.data` files stay the buyer's own journal.

| `source` | Written when | Price context |
| --- | --- | --- |
| `live_gate` | refused before any browser (pckt live totals) | `sellChf`, `liveLanes`, `cheapestChf` |
| `checkout` | page result: bought / verdict / retry, Shopify and Galaxus | + `chosenLane`, `pageTotalChf`, `stockxOrderNumber` |
| `rebuy_sweep` | a cancelled StockX buy the sweep will not rebuy (`rebuy_window`, `rebuy_no_slug`, `rebuy_<precheck>`) | `sellChf` |
| `queue_skip` | a line that never becomes a job (`no_size`, `no_slug`, `non_stockx`) | `sellChf` |

`queue_skip` / `rebuy_sweep` are deduped in memory per (lineKey, status, reason) for 24 h.
Writes never throw and are skipped in `--dry`. `channel` is `shopify`, `galaxus_dd` or `galaxus_wh`.

## Galaxus warehouse orders in the general queue

`STOCKX_BUYER_GALAXUS_WAREHOUSE=1` puts `warehouse_delivery` orders in the night queue with the
same guards and order as direct delivery (oldest first, never-buy, owned stock, live gate,
spend cap). Default `0`: warehouse lines are bought only through `line-overrides.json`.

## Not covered yet

- Shopify margin fallback to the other lane after Review Order (margin gate fails closed).
- Alerting channel needs `STOCKX_ALERT_SLACK_WEBHOOK_URL` (or `SLACK_WEBHOOK_URL`).
