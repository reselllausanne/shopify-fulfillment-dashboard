# StockX never-buy list

Code: `lib/stockxAutoCheckout/neverBuyStockx.ts` (`NEVER_BUY_STOCKX`). Substring match, case-insensitive, on title/sku/mpn/gtin/supplierPid/providerKey.

| Product | MPN | Supplier SKU | GTIN | Why |
|---|---|---|---|---|
| Nike Varsity Elite Backpack White/Black/Metallic Silver (32 L) | HM9965-010 | STX_198480965312 | 198480965312 | In warehouse stock; auto buyer bought it on StockX anyway (2026-11-26). Galaxus product ID 66120208. |
| UGG Classic Ultra Mini (not Platform) | styles 1116109, 1137391 | 1116109-* / 1137391-* | every GTIN of those styles | Never buy. Ultra Mini Platform, Cityfunc, Biarritz stay buyable. |
| UGG Lowmel Sand EU 38 / 39 / 40 | 1144032-SAN, 1152410K-SAN | women's 38 `196565724335`, 39 `196565724373`, 40 `196565724380`; kids 38 `196565669575` | same | Sand only, those sizes. Other Lowmel colors and other Sand sizes stay buyable. Label `lowmel_sand_38_39`. |

Enforced in:
- `isClearlyNotStockxBuyable` (Shopify queue, Shopify checkout slug-missing/hold, Galaxus night `resolvePair`) → label `never_buy_stockx`.
- `resolveGalaxusStxBuyCandidate` (Galaxus batch + candidate listing) → reason `never_buy_stockx`.
- `buildNightQueue` (pair never enqueued).

VPS data (not code): `/app/.data/galaxus-skip-orders.txt` + `night-buyer-state.json` entries `status=done reason=never_buy_stockx`.
