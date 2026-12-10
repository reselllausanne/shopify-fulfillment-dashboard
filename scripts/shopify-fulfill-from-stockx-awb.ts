/**
 * Mark Shopify orders as fulfilled from the StockX parcel number we already hold, WITHOUT the
 * Shopify customer e-mail (Théo, 2026-12-10: "ça faut ship mais sans que le client reçoive le mail").
 *
 * Scope: OrderMatch rows with a StockX AWB and no ShopifyFulfillmentRecord (StockX ships the pair
 * straight to the customer; the Shopify order stayed "unfulfilled", so the admin showed no
 * shipment). For each row:
 *   - Shopify already has a fulfillment carrying this AWB, or the order is fully fulfilled
 *     → only write our ShopifyFulfillmentRecord (nothing sent to Shopify).
 *   - the line is still open → fulfillmentCreate with tracking, notifyCustomer=false, then record.
 *   - otherwise → skipped with a reason.
 *
 * Dry run by default (prints the plan). `--apply` performs the writes.
 *
 *   npx tsx scripts/shopify-fulfill-from-stockx-awb.ts [--days 90] [--limit 0] [--apply]
 */
import { randomUUID } from "node:crypto";
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { createFulfillment } from "@/lib/shopifyFulfillment";
import { carrierFromTrackingUrl } from "@/lib/stockxAwbBackfill";

type MatchRow = {
  shopifyOrderId: string;
  shopifyOrderName: string | null;
  shopifyLineItemId: string | null;
  shopifySku: string | null;
  shopifyProductTitle: string | null;
  stockxAwb: string;
  stockxTrackingUrl: string | null;
  stockxStatus: string | null;
  shopifyCreatedAt: Date | null;
};

type OrderState = {
  order: {
    id: string;
    name: string;
    displayFulfillmentStatus: string;
    fulfillments: Array<{ status: string; trackingInfo: Array<{ number: string | null }> }>;
    fulfillmentOrders: {
      nodes: Array<{
        id: string;
        status: string;
        lineItems: {
          nodes: Array<{
            id: string;
            remainingQuantity: number;
            lineItem: { id: string; sku: string | null } | null;
          }>;
        };
      }>;
    };
  } | null;
};

const ORDER_STATE_QUERY = /* GraphQL */ `
query OrderStateForAwbFulfill($orderId: ID!) {
  order(id: $orderId) {
    id
    name
    displayFulfillmentStatus
    fulfillments(first: 50) { status trackingInfo { number } }
    fulfillmentOrders(first: 20) {
      nodes {
        id
        status
        lineItems(first: 100) {
          nodes { id remainingQuantity lineItem { id sku } }
        }
      }
    }
  }
}
`;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "") : null;
}

function carrierFor(awb: string, url: string | null): string | null {
  const fromUrl = carrierFromTrackingUrl(url);
  if (fromUrl && !fromUrl.includes(".")) return fromUrl;
  if (/^1Z/i.test(awb)) return "UPS";
  return fromUrl;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const apply = process.argv.includes("--apply");
  const days = Math.max(1, Number(arg("days") ?? 90) || 90);
  const limit = Math.max(0, Number(arg("limit") ?? 0) || 0);

  const rows = await prisma.$queryRaw<MatchRow[]>`
    SELECT m."shopifyOrderId", m."shopifyOrderName", m."shopifyLineItemId", m."shopifySku",
           m."shopifyProductTitle", m."stockxAwb", m."stockxTrackingUrl", m."stockxStatus", m."shopifyCreatedAt"
    FROM public."OrderMatch" m
    WHERE m."stockxAwb" IS NOT NULL
      AND m."shopifyCreatedAt" > now() - (${days} || ' days')::interval
      AND NOT EXISTS (SELECT 1 FROM public."ShopifyFulfillmentRecord" f WHERE f."shopifyOrderId" = m."shopifyOrderId")
    ORDER BY m."shopifyCreatedAt" DESC
  `;
  const selected = limit > 0 ? rows.slice(0, limit) : rows;
  console.log(`${apply ? "APPLY" : "DRY RUN"} — ${selected.length} line(s) on ${new Set(selected.map((r) => r.shopifyOrderId)).size} order(s), window ${days} d`);

  const byOrder = new Map<string, MatchRow[]>();
  for (const r of selected) byOrder.set(r.shopifyOrderId, [...(byOrder.get(r.shopifyOrderId) ?? []), r]);

  const tally: Record<string, number> = {};
  const bump = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);

  for (const [orderId, lines] of byOrder) {
    let state: OrderState["order"] = null;
    try {
      const { data, errors } = await shopifyGraphQL<OrderState>(ORDER_STATE_QUERY, { orderId });
      if (errors?.length) throw new Error(JSON.stringify(errors).slice(0, 200));
      state = data?.order ?? null;
    } catch (error: any) {
      for (const l of lines) {
        console.log(`${l.shopifyOrderName ?? orderId}\tskip:order_query_failed\t${l.stockxAwb}\t${error?.message ?? error}`);
        bump("skip:order_query_failed");
      }
      continue;
    }
    if (!state) {
      for (const l of lines) { console.log(`${l.shopifyOrderName ?? orderId}\tskip:order_not_found\t${l.stockxAwb}`); bump("skip:order_not_found"); }
      continue;
    }
    const existingAwbs = new Set(
      state.fulfillments.flatMap((f) => f.trackingInfo.map((t) => String(t.number ?? "").trim()).filter(Boolean))
    );
    const openLines = state.fulfillmentOrders.nodes
      .filter((fo) => !["CLOSED", "CANCELLED", "INCOMPLETE"].includes(fo.status))
      .flatMap((fo) => fo.lineItems.nodes.filter((li) => li.remainingQuantity > 0).map((li) => ({ fo, li })));

    for (const l of lines) {
      const name = state.name;
      const label = `${name}\t${(l.shopifyProductTitle ?? "").slice(0, 34)}\t${l.shopifySku ?? ""}\t${l.stockxAwb}`;
      let action: "record_only" | "fulfill" | "skip" = "skip";
      let reason = "";
      let target: (typeof openLines)[number] | null = null;
      if (existingAwbs.has(l.stockxAwb)) {
        action = "record_only"; reason = "awb_already_in_shopify";
      } else {
        target = openLines.find((o) => o.li.lineItem?.id && o.li.lineItem.id === l.shopifyLineItemId) ?? null;
        if (!target && openLines.length === 1 && lines.length === 1) target = openLines[0]!;
        if (target) action = "fulfill";
        else if (state.displayFulfillmentStatus === "FULFILLED") { action = "record_only"; reason = "order_fulfilled_in_shopify"; }
        else reason = openLines.length === 0 ? "no_open_line" : "line_not_matched";
      }
      const key = action === "skip" ? `skip:${reason}` : action;
      bump(key);
      if (!apply) { console.log(`${label}\t${key}`); continue; }

      let status = reason;
      if (action === "fulfill" && target) {
        const res = await createFulfillment({
          notifyCustomer: false,
          trackingInfo: { number: l.stockxAwb, url: l.stockxTrackingUrl, company: carrierFor(l.stockxAwb, l.stockxTrackingUrl) },
          lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: target.fo.id, fulfillmentOrderLineItems: [{ id: target.li.id, quantity: 1 }] }],
        });
        const errs = res?.fulfillmentCreate?.userErrors ?? [];
        if (errs.length || !res?.fulfillmentCreate?.fulfillment) {
          console.log(`${label}\tERROR\t${JSON.stringify(errs).slice(0, 200)}`);
          bump("error"); tally.fulfill -= 1;
          continue;
        }
        status = res.fulfillmentCreate.fulfillment.status;
        target.li.remainingQuantity -= 1;
        await sleep(300);
      }
      if (action === "fulfill" || action === "record_only") {
        await prisma.shopifyFulfillmentRecord.upsert({
          where: { shopifyOrderId_trackingNumber: { shopifyOrderId: orderId, trackingNumber: l.stockxAwb } },
          create: {
            id: randomUUID(),
            shopifyOrderId: orderId,
            shopifyOrderName: name,
            trackingNumber: l.stockxAwb,
            trackingUrl: l.stockxTrackingUrl,
            trackingCompany: carrierFor(l.stockxAwb, l.stockxTrackingUrl),
            status,
            sourceAwb: l.stockxAwb,
            actorRole: "script:stockx-awb-backfill",
          },
          update: { status, sourceAwb: l.stockxAwb, actorRole: "script:stockx-awb-backfill" },
        });
        console.log(`${label}\t${key}\t${status}`);
      } else {
        console.log(`${label}\t${key}`);
      }
    }
  }
  console.log("summary", JSON.stringify(tally));
  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
