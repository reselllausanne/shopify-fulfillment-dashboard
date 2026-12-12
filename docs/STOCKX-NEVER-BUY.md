# StockX never-buy list

Code: `lib/stockxAutoCheckout/neverBuyStockx.ts` (`NEVER_BUY_STOCKX`). Substring match, case-insensitive, on title/sku/mpn/gtin/supplierPid/providerKey.

| Product | MPN | Supplier SKU | GTIN | Why |
|---|---|---|---|---|
| Nike Varsity Elite Backpack White/Black/Metallic Silver (32 L) | HM9965-010 | STX_198480965312 | 198480965312 | In warehouse stock; auto buyer bought it on StockX anyway (2026-11-26). Galaxus product ID 66120208. |
| UGG Classic Ultra Mini (not Platform) | styles 1116109, 1137391 | 1116109-* / 1137391-* | every GTIN of those styles | Never buy. Ultra Mini Platform, Cityfunc, Biarritz stay buyable. |
| UGG Lowmel (all colors, all sizes), every UGG Mini boot and Platform | 1144032, 1152410K, 1016222, 1116109, 1137391, 1135092 + titles | Lowmel Sand 38-40 GTINs `196565724335`, `196565724373`, `196565724380`, kids `196565669575` | same | Stock we manage (user 2026-12-11). Labels `ugg_stock_managed`, `classic_ultra_mini`, `lowmel_sand_38_39`. |

Enforced in:
- `isClearlyNotStockxBuyable` (Shopify queue, Shopify checkout slug-missing/hold, Galaxus night `resolvePair`) → label `never_buy_stockx`.
- `resolveGalaxusStxBuyCandidate` (Galaxus batch + candidate listing) → reason `never_buy_stockx`.
- `buildNightQueue` (pair never enqueued).

VPS data (not code): `/app/.data/galaxus-skip-orders.txt` + `night-buyer-state.json` entries `status=done reason=never_buy_stockx`.

## Runtime list (no deploy)

Add entries on the VPS without a deploy (a deploy kills the in-flight Galaxus feed run):

```bash
# /opt/resell/.data is mounted as /app/.data in the containers
cat /opt/resell/.data/stockx-never-buy.json
[
  { "token": "DD1391-100", "label": "panda_in_stock" },
  "195866143468"
]
```

- File: `$STOCKX_NEVER_BUY_FILE`, else `<NIGHT_BUYER_DATA_DIR or ./.data>/stockx-never-buy.json`.
- Same substring match as the code list (title/sku/mpn/gtin/supplierPid/providerKey). Tokens < 6 chars are ignored.
- Re-read on mtime change (no restart). Missing / invalid file = code list only.
- Durable entries still belong in `NEVER_BUY_STOCKX` (code + test) at the next batched merge.

## Galaxus pre-buy dedupe

Before a Galaxus checkout the night buyer now runs the same unlinked-StockX-buy search as Shopify
(`lib/stockxAutoCheckout/galaxusPrebuyDedupe.ts`, both accounts, product + size, since order date - 24 h).
Any unlinked hit → `needs_review` / `prebuy_dedupe` + one Slack note; StockX list unreadable → `parked` /
`prebuy_unavailable` (no buy). Kill switch: `GALAXUS_PREBUY_DEDUPE=0`.
