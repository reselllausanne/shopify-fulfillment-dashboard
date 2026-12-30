# GOAT buyer

Prepares on goat.com, in our own account, the purchase of the customer pairs that were sold at a GOAT price (`lib/orderbook/goatSale.ts`).
Off by default. Code: `lib/goat/` (`buyer.ts` the logic, `buyRules.ts` the rules, `checkout.ts` the page, `claims.ts` the
marks, `buyerDeps.ts` our database), CLI: `scripts/goat-buyer.ts`, run in the ops container (it holds the GOAT session).

## What it buys

A pair on « À acheter » (nobody bought it, or StockX cancelled the purchase, and our shelves do not hold it), sold at a GOAT
price, not express, not delivered abroad, one pair on the shop line. Whatever its age, as long as the channel keeps the order
open; a shop line is read on the shop itself just before the purchase. Every 10 minutes from 08:00 to 22:00 in Zurich, 3 pairs
at most per pass.

## Paid with PayPal, never with the card (Théo, 2026-12-29)

The buyer brings GOAT to « Place Order with PayPal » and sends PayPal's link to the phone (« À valider sur PayPal »). A person
confirms there, nothing is debited before. PayPal shows our server a robot check, which is never worked around: this
tap cannot be automated. The card saved on the GOAT account has no door in the code: its request never leaves the browser.
GOAT finishes the order when PayPal sends the person back to goat.com: use a device signed in to our GOAT account.

## What GOAT's order must say before the link is sent (`draftProblem`)

Same product, same size, new, good box, delivered to the warehouse (`GOAT_ADDRESS_ID`), at most **500 CHF** for the pair and
**1,000 CHF** in the day (Théo, 2026-12-28), and no loss once the channel's fees are out. An order waiting for 3 days or
more accepts a small loss: 25 CHF and 15 % of the sale at most (`smallLossChf`). `buy <order> --max=<chf>` typed by a
person replaces this loss rule by their own limit; the two caps stay. Cost = GOAT's own total × the
dollar of the day × 1.081 + 20 CHF, + 4 % for PayPal's exchange fee (`GOAT_PAYPAL_FX`, to correct with a first statement).

## Never twice

1. The claim file (`.data/goat-buyer/claims/`) is written, **then** the StockX buyer's attempts are read. The StockX buyer
   writes its attempt, **then** reads the claim (`takenByGoat`). The two can never both go on.
2. Everything that says « already bought » is read: ledger, order book, StockX links, purchase mails. Read again just
   before the click. Bought by hand and not noted: GOAT's mails (read even with
   `STOCKX_PREBUY_SKIP_GMAIL=1`) and the StockX account's purchases of that model and size linked to no order. A read that
   fails blocks the purchase.
3. The claim says « waiting » before the phone rings, and stays as long as PayPal can take the link (3 h to open it, 3 h to
   confirm it, `LINK_MS` = 7 h). The day's cap counts it.
4. Every request that writes to GOAT is stopped unless listed (`mayWrite`). PayPal has its own door (`paypalGate`): this
   order, once.
5. One GOAT order never serves two customers: a number already on another claim is refused.

## What happens next (`settleWaiting`, every 10 minutes, at any hour, even when the buyer is off)

| GOAT's history | What happens |
| --- | --- |
| shows the order | written in the order book (GOAT + order number), StockX line held, phone |
| does not show it, less than 7 h | nothing: the pair stays kept; after 2 h the phone is reminded once, the link still lives 1 h |
| does not show it after 7 h | the link is dead, the pair is free, a new link at the next pass |
| cancelled | the pair is free, phone |
| cannot be read | nothing changes |

GOAT refuses, or the page does not follow: nothing paid; StockX may have the pair; tried again after 12 h. The phone rings only
when the pair may already be bought; everything else is in the morning list (see `docs/STOCKX-BUYER.md`, « What the phone
says »). The size bar of GOAT's page loops: each size exists several times, most of them off screen, and `clickSize` takes
the copy on screen. « Plus aucun vendeur » is read on the page, without a second try.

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
… list [order] · quote <order> [--size=10] · buy <order> --max=<chf> · check · on · off · free <key>
```

`quote` goes up to the payment page and pays nothing. `buy` prints the link and sends it to the phone. `check` reads GOAT now.
