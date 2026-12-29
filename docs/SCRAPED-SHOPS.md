# Companys and Tally Weijl

Two Swiss fashion shops read once a day to be resold **on Galaxus only**, never on the website (Théo, 2026-12-28).

| | Companys (`cpy`) | Tally Weijl (`tly`) |
| --- | --- | --- |
| Reader | `scripts/run-companys-scrape.ts`, ~21 min, 17,400 pages | `scripts/run-tally-scrape.ts`, ~3 s, the shop's own product search |
| Cost | shop price + 5.50 up to 69 CHF | shop price: bought in groups, delivered free above 70 CHF |
| Price sent | cost + 30 %, at least 15 CHF | cost + 30 %, at least 10 CHF |
| Limit | never above the brand's normal price | same (`SCRAPER_TLY_MAX_OVER_NORMAL`, 1 to 2) |

- Quantity: half of the shop's stock, at most 12. A last piece is never offered.
- Without `--write` a reader only fills `.data/<shop>/`. With it, `SupplierVariant` and `VariantMapping` are updated.
- A read that fails its checks takes nothing off sale it did not see, and rings the phone. A size not seen for 2 days counts
  as sold out (`inventory/availableStock.ts`).
- Server: `scripts/run-scraped-shop-detached.sh companys|tally` (cron lines in its header), logs in `/opt/resell/logs`.

## Category and size

Decided when the shop is read (`app/lib/scrapedShopKinds.ts`), kept as `supplierProductType = kind:<kind>`. No category = not
offered. Official list: `Producttypes.xlsx`, attached to « 2 Data Preparation Stage 2 » of Galaxus's public partner
documentation (confdg.atlassian.net, pages 168665885373 in English and 171675230242 in German, same type ids).

## Selling

On Galaxus since 2026-12-29 (Théo's go): `cpy` and `tly` are in `GALAXUS_FEED_SUPPLIER_ALLOWLIST` and
`GALAXUS_STOCK_POSITIVE_ALLOWLIST` (server `.env`). To stop a shop: remove its key from the second list only and recreate the
containers, so Galaxus receives stock 0. Out of the first list too, the last offer could stay up at Galaxus.

Purchases are made by hand, no robot. A sale shows in « À acheter » with the shop's page, price and size, and rings the
phone once per order line (`lib/orderbook/shopSale.ts`, `shopOrderAlert.ts`; `SHOP_ORDER_ALERT=0` stops the phone).
