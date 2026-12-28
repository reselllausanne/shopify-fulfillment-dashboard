# GOAT buyer

Buys on goat.com, in our own account, the customer pairs that were sold at a GOAT price (`lib/orderbook/goatSale.ts`).
Off by default. Code: `lib/goat/` (`buyer.ts` the logic, `buyRules.ts` the rules, `checkout.ts` the page, `claims.ts` the
marks, `buyerDeps.ts` our database), CLI: `scripts/goat-buyer.ts`, run in the ops container (it holds the GOAT session).

## What it buys

A pair on « À acheter » (nobody bought it, or StockX cancelled the purchase, and our shelves do not hold it), sold at a GOAT
price, not express, not delivered abroad, one pair on the shop line. Whatever its age, as long as the channel keeps the order
open; a shop line is read on the shop itself just before the purchase. Every 10 minutes from 08:00 to 22:00 in Zurich, 3 pairs
at most per pass.

## What GOAT's order must say before it is paid (`draftProblem`)

Same product, same size, new, good box, delivered to the warehouse (`GOAT_ADDRESS_ID`), at most **500 CHF** for the pair and
**1,000 CHF** in the day (Théo, 2026-12-28), and no loss once the channel's fees are out. An order waiting for 3 days or
more accepts a small loss: 25 CHF and 15 % of the sale at most (`smallLossChf`). `buy <order> --max=<chf>` typed by a
person replaces this loss rule by their own limit; the two caps stay. Cost = GOAT's own total × the
dollar of the day × 1.081 + 20 CHF, + 2 % of exchange fee on the card (`GOAT_CARD_FX`).

## Never twice

1. The claim file (`.data/goat-buyer/claims/`) is written, **then** the StockX buyer's attempts are read. The StockX buyer
   writes its attempt, **then** reads the claim (`takenByGoat`). The two can never both go on.
2. Everything that says « already bought » is read: ledger, order book, StockX links, purchase mails. Read again just
   before the click. Bought by hand and not noted: GOAT's mails (read even with
   `STOCKX_PREBUY_SKIP_GMAIL=1`) and the StockX account's purchases of that model and size linked to no order. A read that
   fails blocks the purchase.
3. « paying » is on disk before the click. After a crash it becomes « unknown ».
4. Every request that writes to GOAT is stopped unless listed (`mayWrite`). The payment has its own door (`payGate`): this
   order, this total, once; a second time only with the bank's proof.
5. No clear answer → « unknown »: the pair stays blocked, `goat.halt` stops the buyer, the phone rings.

## GOAT's answer

| Answer | What happens |
| --- | --- |
| accepted | written in the order book (GOAT + order number), StockX line held, phone |
| bank confirmation asked (3-D Secure) | phone; 5 minutes to confirm in the card's app |
| card empty or declined | nothing paid; phone « Carte GOAT refusée »; every purchase waits 3 h, then one try |
| refused, or nothing left the page (robot check) | nothing paid; StockX may have the pair; phone with the link, once a week per pair, never for a pair at a loss; tried again after 12 h |
| anything else | « unknown », see 5 |

A robot check is never worked around: a person buys the pair.

## After the purchase, as for StockX

`follow.ts` reads GOAT's history every 2 h while a purchase is on its way (once a day otherwise), typed by hand or bought here:

- **the channel's record** (`link.ts`): Galaxus `GalaxusExternalBuy` (supplier GOAT), shop `OrderMatch` (number `GOAT-<n>`),
  with cost, status, parcel number and expected date. The parcel scan at the desk, the cost of the order and the customer's
  tracking page read it;
- **the customer** (shop): « bought » at the purchase, « checked, on its way to Switzerland » when GOAT ships;
- **the order book**: sent, delivered (never scanned → « À traiter »), late. GOAT gives no date: purchase + 15 days, reached by
  8 of our 10 last purchases;
- **cancelled or refunded by GOAT** (about 1 in 8): phone, the record is closed and both buyers may have the pair again.

## Commands

```bash
docker exec resell-worker-ops-background-1 npx tsx scripts/goat-buyer.ts status
… list [order] · quote <order> [--size=10] · buy <order> --max=<chf> · on · off · resume · free <key>
```

`quote` goes up to the payment page and pays nothing. After an « unknown »: look at the order on goat.com; bought → note it on
« À acheter » and `resume`; not bought → `free <key>` and `resume`.
