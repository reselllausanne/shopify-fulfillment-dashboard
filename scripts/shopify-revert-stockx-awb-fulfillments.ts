/**
 * REVERT of scripts/shopify-fulfill-from-stockx-awb.ts (2026-12-10).
 *
 * The StockX AWB is the parcel StockX sends to OUR warehouse (Bussigny), never the customer's
 * tracking. The customer tracking only exists once the pair is scanned at /scan and a Swiss Post
 * label is created. Marking Shopify orders fulfilled with the DHL/UPS AWB was wrong.
 *
 * This script:
 *   1. for every ShopifyFulfillmentRecord written by that script (actorRole script:stockx-awb-backfill),
 *      finds the Shopify fulfillment carrying the same tracking number created on 2026-12-10 after 13:50Z
 *      and cancels it (fulfillmentCancel: no customer e-mail);
 *   2. deletes those ShopifyFulfillmentRecord rows.
 *
 * Dry run by default. `--apply` performs the writes.
 */
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

const ACTOR = "script:stockx-awb-backfill";
const SINCE = Date.parse("2026-12-10T13:50:00Z");

const ORDER_Q = /* GraphQL */ `
query OrderFulfillmentsForRevert($orderId: ID!) {
  order(id: $orderId) {
    id name displayFulfillmentStatus
    fulfillments(first: 50) { id status createdAt trackingInfo { number } }
  }
}`;
const CANCEL_M = /* GraphQL */ `
mutation FulfillmentCancelRevert($id: ID!) {
  fulfillmentCancel(id: $id) { fulfillment { id status } userErrors { field message } }
}`;

type OrderRes = {
  order: {
    id: string; name: string; displayFulfillmentStatus: string;
    fulfillments: Array<{ id: string; status: string; createdAt: string; trackingInfo: Array<{ number: string | null }> }>;
  } | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const apply = process.argv.includes("--apply");
  const records = await prisma.shopifyFulfillmentRecord.findMany({
    where: { actorRole: ACTOR },
    select: { id: true, shopifyOrderId: true, shopifyOrderName: true, trackingNumber: true, status: true },
    orderBy: { shopifyOrderName: "desc" },
  });
  console.log(`records written by ${ACTOR}: ${records.length}`);
  const byOrder = new Map<string, typeof records>();
  for (const r of records) byOrder.set(r.shopifyOrderId, [...(byOrder.get(r.shopifyOrderId) ?? []), r]);

  const tally = { cancel: 0, cancelled: 0, no_fulfillment_for_awb: 0, error: 0, records_deleted: 0 };
  for (const [orderId, recs] of byOrder) {
    const gid = orderId.startsWith("gid://") ? orderId : `gid://shopify/Order/${orderId}`;
    let state: OrderRes["order"];
    try {
      const { data, errors } = await shopifyGraphQL<OrderRes>(ORDER_Q, { orderId: gid });
      if (errors?.length) throw new Error(JSON.stringify(errors).slice(0, 200));
      state = data?.order ?? null;
    } catch (e: any) {
      console.log(`${recs[0]!.shopifyOrderName}\tERROR query\t${e?.message ?? e}`); tally.error += recs.length; continue;
    }
    if (!state) { console.log(`${recs[0]!.shopifyOrderName}\torder_not_found`); tally.error += recs.length; continue; }
    for (const r of recs) {
      const f = state.fulfillments.find(
        (x) => x.status === "SUCCESS" && Date.parse(x.createdAt) >= SINCE && x.trackingInfo.some((t) => String(t.number ?? "").trim() === r.trackingNumber)
      );
      const label = `${state.name}\t${r.trackingNumber}\t${r.status}`;
      if (!f) { console.log(`${label}\tno_fulfillment_for_awb (record only → delete)`); tally.no_fulfillment_for_awb += 1; continue; }
      tally.cancel += 1;
      if (!apply) { console.log(`${label}\tCANCEL ${f.id} (created ${f.createdAt})`); continue; }
      const { data: res, errors: gqlErrs } = await shopifyGraphQL<{ fulfillmentCancel: { fulfillment: { id: string; status: string } | null; userErrors: Array<{ message: string }> } }>(CANCEL_M, { id: f.id });
      const errs = [...(gqlErrs ?? []), ...(res?.fulfillmentCancel?.userErrors ?? [])];
      if (errs.length || !res?.fulfillmentCancel?.fulfillment) { console.log(`${label}\tERROR cancel\t${JSON.stringify(errs).slice(0, 200)}`); tally.error += 1; continue; }
      console.log(`${label}\tCANCELLED ${f.id} → ${res.fulfillmentCancel.fulfillment.status}`); tally.cancelled += 1;
      await sleep(300);
    }
  }
  if (apply && tally.error === 0) {
    const del = await prisma.shopifyFulfillmentRecord.deleteMany({ where: { actorRole: ACTOR } });
    tally.records_deleted = del.count;
  } else if (apply) {
    console.log("records NOT deleted: cancel errors above, fix first");
  }
  console.log("summary", JSON.stringify(tally));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
