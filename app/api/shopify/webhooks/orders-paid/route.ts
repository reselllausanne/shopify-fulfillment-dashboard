import { after, NextResponse } from "next/server";
import { ensureServerCheckoutCompleted } from "@/app/lib/funnel/serverPurchase";
import {
  processOrdersPaidPayload,
  verifyShopifyWebhookHmac,
  webhookSigningSecrets,
  type OrderPaidPayload,
} from "@/shopify/orders/ordersPaidConvergence";
import { tryCompleteExchangeReturnAfterOrderPaid } from "@/shopify/returns/exchangeReturnShipping";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Phase 4.4 — Shopify order webhook trigger.
 *
 * Shopify commits physical stock on orders/paid. We sync the mirror, converge
 * listing mode (keep liquidation when lane stock remains, else revert to dropship),
 * and relist STX when the liquidation lane hits 0. Idempotent on redeliveries.
 *
 * Webhook topic: orders/paid
 * Verify: HMAC-SHA256(raw body, SHOPIFY_API_SECRET) base64 == X-Shopify-Hmac-Sha256
 *
 * Shopify drops a webhook that does not answer within 5 s and, after enough timeouts, removes the
 * subscription. The convergence (Shopify writes, StockX refresh, Galaxus push) takes longer than
 * that, so it runs after the 200 is sent (`after`); the 5-min recent-paid cron is the safety net,
 * both are idempotent per order line (ShopifyPaidLineState).
 */

export async function POST(req: Request) {
  const rawBuf = Buffer.from(await req.arrayBuffer());
  const hmac = req.headers.get("x-shopify-hmac-sha256");
  const topic = req.headers.get("x-shopify-topic") ?? "";
  const shop = req.headers.get("x-shopify-shop-domain") ?? "";
  const webhookId = req.headers.get("x-shopify-webhook-id") ?? "";

  const verified = verifyShopifyWebhookHmac(rawBuf, hmac);
  if (!verified) {
    console.warn("[shopify][webhook][orders-paid] hmac mismatch", {
      topic,
      shop,
      webhookId,
      secretCandidates: webhookSigningSecrets().length,
      bodyBytes: rawBuf.length,
    });
    return NextResponse.json({ ok: false, error: "invalid_hmac" }, { status: 401 });
  }

  let payload: OrderPaidPayload;
  try {
    payload = JSON.parse(rawBuf.toString("utf8"));
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }

  const items = Array.isArray(payload.line_items) ? payload.line_items : [];
  const orderId = String(payload.admin_graphql_api_id ?? payload.id ?? "");
  const receivedAt = Date.now();

  after(async () => {
    let gtins: string[] = [];
    let results: Awaited<ReturnType<typeof processOrdersPaidPayload>>["results"] = [];
    try {
      const processed = await processOrdersPaidPayload(payload);
      gtins = processed.gtins;
      results = processed.results;
    } catch (err: any) {
      console.error("[shopify][webhook][orders-paid] gtin resolve failed", {
        orderId,
        error: err?.message ?? err,
      });
    }

    let funnelBackup: Awaited<ReturnType<typeof ensureServerCheckoutCompleted>> | null = null;
    try {
      funnelBackup = await ensureServerCheckoutCompleted(payload);
    } catch (err: unknown) {
      console.error("[shopify][webhook][orders-paid] funnel backup failed", {
        orderId,
        error: err instanceof Error ? err.message : err,
      });
    }

    let exchangeReturn:
      | Awaited<ReturnType<typeof tryCompleteExchangeReturnAfterOrderPaid>>
      | null = null;
    try {
      exchangeReturn = await tryCompleteExchangeReturnAfterOrderPaid(payload);
    } catch (err: unknown) {
      console.error("[shopify][webhook][orders-paid] exchange return after paid failed", {
        orderId,
        error: err instanceof Error ? err.message : err,
      });
    }

    console.info("[shopify][webhook][orders-paid] processed", {
      topic,
      shop,
      webhookId,
      orderId,
      lineItems: items.length,
      gtins: gtins.length,
      changed: results.filter((r) => r.changed).length,
      errors: results.filter((r) => r.error).length,
      funnelBackup,
      exchangeReturn,
      durationMs: Date.now() - receivedAt,
    });
  });

  // Answer at once: Shopify only needs the acknowledgement.
  return NextResponse.json({ ok: true, orderId, lineItems: items.length, queued: true });
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    endpoint: "POST /api/shopify/webhooks/orders-paid",
    verify: "HMAC-SHA256(raw body, SHOPIFY_API_SECRET) base64 == X-Shopify-Hmac-Sha256",
    secretEnvKeys: ["SHOPIFY_API_SECRET", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_WEBHOOK_SECRET"],
  });
}
