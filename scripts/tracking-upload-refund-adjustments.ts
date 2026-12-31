#!/usr/bin/env npx tsx
/**
 * Tell Google Ads about cancelled and refunded orders (production purchase action).
 *
 * Default = dry run (reads Shopify, sends nothing).
 *   npx tsx scripts/tracking-upload-refund-adjustments.ts --days=4
 *   npx tsx scripts/tracking-upload-refund-adjustments.ts --days=54 --validate-only   (Google checks, changes nothing)
 *   npx tsx scripts/tracking-upload-refund-adjustments.ts --days=4 --live
 *   npx tsx scripts/tracking-upload-refund-adjustments.ts --supersede=<order id>,<order id> --live
 *
 * --days = how far back to look for orders that changed. The daily timer uses 4: a refund always
 * touches the order, and Google applies the same adjustment only once however often it is sent.
 * --supersede = only these orders, dated now, to replace a wrong value already sent. One-off use:
 * Google caps the number of adjustments per sale.
 * Reads Shopify only; writes nothing there. Logs order ids only, never customer data.
 */
import "dotenv/config";

import { resolveAdsConfig } from "../adsanalytics/config";
import { uploadConversionAdjustments, type ConversionAdjustmentBody } from "../adsanalytics/google/conversionAdjustments";
import { shopifyGraphQL } from "../lib/shopifyAdmin";
import {
  MAX_CONVERSION_AGE_DAYS,
  REFUND_ADJUSTMENTS_APPROVED_AT,
  REFUND_ADJUSTMENT_ACTION_ID,
  classifyAdjustmentResult,
  decideRefundAdjustment,
  refundAdjustmentsGate,
  type AdjustmentOutcome,
  type RefundOrder,
} from "../tracking/adapters/googleAdsRefundAdjustments";

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
}

type OrderNode = {
  id: string;
  createdAt: string;
  cancelledAt: string | null;
  test: boolean;
  originalTotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
  totalReceivedSet: { shopMoney: { amount: string } };
  totalRefundedSet: { shopMoney: { amount: string } };
  refunds: Array<{ createdAt: string }>;
};

const ORDERS_QUERY = `query RefundAdjustmentOrders($after: String, $query: String!) {
  orders(first: 100, after: $after, sortKey: UPDATED_AT, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id createdAt cancelledAt test
      originalTotalPriceSet { shopMoney { amount currencyCode } }
      totalReceivedSet { shopMoney { amount } }
      totalRefundedSet { shopMoney { amount } }
      refunds { createdAt }
    }
  }
}`;

async function loadChangedOrders(days: number, now: Date): Promise<RefundOrder[]> {
  const updatedSince = new Date(now.getTime() - days * 86_400_000).toISOString();
  // One day of margin over Google's limit; the decision itself applies the exact limit.
  const createdSince = new Date(now.getTime() - (MAX_CONVERSION_AGE_DAYS + 1) * 86_400_000).toISOString();
  const query = `updated_at:>='${updatedSince}' created_at:>='${createdSince}'`;
  const out: RefundOrder[] = [];
  let after: string | null = null;
  for (let page = 0; page < 200; page += 1) {
    const res: any = await shopifyGraphQL(ORDERS_QUERY, { after, query });
    if (res.errors?.length) throw new Error(`Shopify: ${JSON.stringify(res.errors).slice(0, 400)}`);
    const conn = res.data?.orders;
    if (!conn) throw new Error("Shopify: no orders in the answer");
    for (const n of conn.nodes as OrderNode[]) {
      const refundDates = (n.refunds ?? []).map((r) => Date.parse(r.createdAt)).filter((t) => Number.isFinite(t));
      out.push({
        orderId: n.id.slice(n.id.lastIndexOf("/") + 1),
        createdAt: new Date(n.createdAt),
        cancelledAt: n.cancelledAt ? new Date(n.cancelledAt) : null,
        originalTotal: Number(n.originalTotalPriceSet.shopMoney.amount),
        received: Number(n.totalReceivedSet.shopMoney.amount),
        refunded: Number(n.totalRefundedSet.shopMoney.amount),
        lastRefundAt: refundDates.length ? new Date(Math.max(...refundDates)) : null,
        currency: n.originalTotalPriceSet.shopMoney.currencyCode || "CHF",
        test: n.test === true,
      });
    }
    if (!conn.pageInfo.hasNextPage) return out;
    after = conn.pageInfo.endCursor;
  }
  throw new Error("Shopify: more than 20 000 changed orders, refusing to go on");
}

async function main() {
  const supersede = (arg("supersede") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (supersede.some((id) => !/^\d+$/.test(id))) throw new Error("--supersede takes numeric Shopify order ids");
  const daysArg = Number(supersede.length ? MAX_CONVERSION_AGE_DAYS + 1 : (arg("days") ?? 4));
  if (!Number.isFinite(daysArg)) throw new Error("--days must be a number");
  const days = Math.max(1, Math.min(MAX_CONVERSION_AGE_DAYS + 1, daysArg));
  const live = arg("live") === "true";
  const validateOnly = arg("validate-only") === "true" && !live;
  const now = new Date();

  const gate = refundAdjustmentsGate();
  console.log(
    `refund adjustments → action ${REFUND_ADJUSTMENT_ACTION_ID}, approved ${REFUND_ADJUSTMENTS_APPROVED_AT}, gate open=${gate.open} ${gate.reasons.join("; ")}`,
  );
  if ((live || validateOnly) && !gate.open) throw new Error(`gate closed: ${gate.reasons.join("; ")}`);

  const ads = resolveAdsConfig();
  const changed = await loadChangedOrders(days, now);
  const orders = supersede.length ? changed.filter((o) => supersede.includes(o.orderId)) : changed;
  if (supersede.length && orders.length !== new Set(supersede).size) {
    throw new Error(`--supersede: found ${orders.length} of ${new Set(supersede).size} orders, nothing sent`);
  }

  const skipped: Record<string, number> = {};
  const bodies: ConversionAdjustmentBody[] = [];
  const removed: number[] = [];
  for (const order of orders) {
    const decision = decideRefundAdjustment(order, ads.customerId, now, { supersede: supersede.length > 0 });
    if (decision.kind === "skip") {
      skipped[decision.reason] = (skipped[decision.reason] ?? 0) + 1;
      continue;
    }
    bodies.push(decision.body);
    removed.push(decision.removedValue);
  }

  const mode = live ? "live" : validateOnly ? "validate_only" : "dry_run";
  const outcomes: Record<AdjustmentOutcome, number> = {
    accepted: 0,
    not_from_ads: 0,
    already_sent: 0,
    too_recent: 0,
    too_old: 0,
    error: 0,
  };
  const acceptedByType = { RETRACTION: 0, RESTATEMENT: 0 };
  let acceptedRemovedValue = 0;
  const errors: Array<{ orderId: string; code: string; message: string }> = [];

  if (mode !== "dry_run" && bodies.length > 0) {
    const results = await uploadConversionAdjustments(ads, bodies, { validateOnly });
    results.forEach((row, i) => {
      const outcome = classifyAdjustmentResult(row.ok ? null : row.code);
      outcomes[outcome] += 1;
      if (outcome === "accepted") {
        acceptedByType[bodies[i].adjustmentType] += 1;
        acceptedRemovedValue += removed[i];
      }
      if (!row.ok && outcome === "error") errors.push({ orderId: bodies[i].orderId, code: row.code, message: row.message });
    });
  }

  console.log(
    JSON.stringify(
      {
        mode,
        days,
        ordersChanged: orders.length,
        skipped,
        adjustmentsBuilt: bodies.length,
        retractionsBuilt: bodies.filter((b) => b.adjustmentType === "RETRACTION").length,
        restatementsBuilt: bodies.filter((b) => b.adjustmentType === "RESTATEMENT").length,
        ...(mode === "dry_run" ? {} : { outcomes, acceptedByType, acceptedRemovedValue: Math.round(acceptedRemovedValue * 100) / 100 }),
        errors: errors.slice(0, 20),
      },
      null,
      2,
    ),
  );
  if (mode === "dry_run") console.log("Dry run only. Pass --validate-only (Google checks, nothing changes) or --live.");
  // A refusal we do not understand must fail the job, never pass as a success.
  if (errors.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
