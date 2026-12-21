# Customer mails

Every mail a Shopify customer gets, who sends it, and where its text lives. Decisions of 2026-12-22:
formal address everywhere ("vous" / "Sie"), three languages (fr, de, en), no promotion in order mails,
the supplier is never named. The texts say "article" / "Artikel" / "item", never "pair": the shop also sells
clothing and collectibles.

## Who sends what

| Sender | Mails | Where the template lives |
|---|---|---|
| Shopify (native notifications) | order confirmation, shipping confirmation and updates, out for delivery, delivered, refund, cancellation, returns | Shopify admin → Settings → Notifications. Shopify has no API for these: sources are kept in `shopify/notifications/` and pasted by hand. |
| The app, through Postmark | order steps, delay, seller change, cancelled buy, replaced item, "no seller found" refund, size exchange, item unavailable, founder's note | `app/lib/mailer/templates/` |
| Klaviyo | marketing flows and campaigns | Klaviyo |

## The app's mails

One layout for all of them: `app/lib/mailer/templates/mailLayout.ts`. A mail is described as data (`MailDoc`);
the HTML and the plain-text version both come from that description.

- `brand.ts`: shop name, logo, address, founder's name, colours. A change of shop name is one edit here, or
  the env vars `BRAND_NAME`, `BRAND_SHOP_URL`, `BRAND_LOGO_URL`, `BRAND_ADDRESS`, `BRAND_FOUNDER_NAME`,
  `BRAND_ACCENT_COLOR`. Without `BRAND_LOGO_URL` the header shows the name as text.
- `copy.ts`: shared words (labels, the four steps, delivery promise labels, reassurance block).
- `orderSteps.ts`: one mail per order step, keyed by milestone (`app/lib/stockxStatus.ts`). Sent by
  `sendStockXMilestoneEmail` in `app/lib/mailer/postmark.ts`. The Postmark-hosted templates
  `normal-ship` / `express-ship` are retired.
- `lib/stockxDelayRebuy/narratives.ts` + `emails.ts`: delay, seller replaced, cancelled, replaced, refunded.
- `lib/sav/exchangeMail.ts`: size exchange.
- `unavailable.ts`: item unavailable (`scripts/send-unavailable-mail.ts`).
- `refund.ts`: one mail per refund reason (return refunded, store credit, customer cancellation, late
  gesture). Templates only: not wired to the SAV actions yet, Shopify's own refund notification still goes out.
- `founderNote.ts` + `lib/customerMails/founderNote.ts`: the founder's note, once, a few hours after a
  first order.

Preview of every mail in the three languages, with made-up orders: `/admin/mails`. Its only action sends
the sample to the shop's own inbox (`MAIL_PREVIEW_TO`, else `STOCKX_ALERT_EMAIL`). The list is
`app/lib/mailer/templates/catalog.ts`: a new mail goes there too, so the tests and the preview cover it.

## Shopify's mails

`shopify/notifications/source.ts` writes them as Liquid, in the same look: order confirmation, shipping
confirmation and update, out for delivery, delivered, refund, cancellation. One complete template per
language, because Shopify gives a template no language variable and picks the translated copy itself.
`npm run mails:shopify` writes the files to paste into `shopify/notifications/dist/`; the paste steps
are in `shopify/notifications/README.md`. A test fails when `dist/` is out of date.

The order confirmation reads the promise of each line with the same rule as `resolveDeliveryPromise()`,
written in Liquid, and adapts "what happens next": warehouse steps when everything is 48 h stock, seller
and authenticity steps otherwise. A standard line states no number of days until `standardDays` is set in
`brand.ts` (`BRAND_STANDARD_DAYS="8-14"` for the app's mails). Measured on 2026-12-22 over 120 days, from
order to handover to the Post, in working days: standard median 10, three quarters within 13, nine in ten
within 18.

The preview (`/admin/mails`, group "Mails envoyés par Shopify") renders the templates with liquidjs and a
made-up order (`shopify/notifications/preview.ts`): close to Shopify, not Shopify. The return
notifications are not redesigned yet.

Never name a file `layout.ts` under `app/`: Next takes it for a route layout and the build fails. The mail
layout is `mailLayout.ts` for that reason.

## Delivery promise: three cases

The storefront sells "Express 48H" (pair held in our warehouse) and "Express 2 à 5 jours ouvrés" with the
same line attribute `_delivery=express`. Only `_estimation_livraison` tells them apart.
`resolveDeliveryPromise()` in `app/lib/shopifyLineItemDelivery.ts` returns `h48`, `express` or `standard`
(or null when the line says nothing). Mails and the SAV order page use it. Buying and Swiss Post labels keep
using `deliveryMode`, unchanged.

## Switches

| Env var | Default | Effect |
|---|---|---|
| `FOUNDER_NOTE` | off | `dry` reports who would get the note, `on` sends it |
| `FOUNDER_NOTE_DELAY_HOURS` | 3 | hours after the first order |
| `FOUNDER_NOTE_MAX` | 20 | most notes per pass (every 30 minutes, 08:00 to 20:00 Zurich) |
| `CUSTOMER_SHIPPED_POSTMARK_MAIL` | on | `0` stops our "handed to Swiss Post" mail, once Shopify's redesigned shipping mail is live (today both go out) |
| `POSTMARK_OVERRIDE_TO` | empty | every customer mail goes to this address instead (test setups) |
| `STOCKX_CUSTOMER_DELAY_MAIL`, `UNBUYABLE_REFUND` | unchanged | see `docs/STOCKX-SESSION.md`, `docs/ops/unbuyable-refund.md` |

The founder's note remembers who already got it with one `StockxOrderAlert` row per address
(scope `customer-mail`, type `FOUNDER_NOTE`). Orders older than 48 hours are never picked up.
