/**
 * Shopify line clicked « Passer commande » without an order number on the page.
 * Same order as the Galaxus night buyer: the StockX buying history first (PENDING + HISTORICAL,
 * same product and size, bought after the click, not linked to anything), then the Gmail
 * confirmation. One match is linked and counts as bought. Anything else blocks only this line.
 */
import { loadShopifyLine } from "@/lib/stockxCheckout";
import { linkStockxBuyToShopify } from "@/lib/stockxAutoCheckout/linkAfterBuy";
import { findUnlinkedStockxMatches, type PrebuyStxHit } from "@/lib/stockxAutoCheckout/prebuyDedupe";
import { waitForStockxConfirmationMail } from "@/lib/stockxBuyer/gmailConfirmation";

/** Clock skew between our click time and StockX purchaseDate. */
const CLICK_SKEW_MS = 2 * 60_000;

export type RecoverJob = {
  orderName: string;
  lineItemId: string | null;
  title: string;
  sku: string | null;
  sizeEU: string | null;
  slug: string | null;
  gtin?: string | null;
  createdAt: number;
};

export type ShopifyRecovery =
  | { kind: "linked"; orderNumber: string; lane: "EXPRESS" | "STANDARD"; via: "stockx" | "gmail"; linkError: string | null }
  | { kind: "parked"; readable: boolean; detail: string };

/** Pure: the single unclaimed StockX buy made after the click, if there is exactly one. */
export function pickRecoveredBuy(
  hits: readonly PrebuyStxHit[],
  sinceMs: number,
  claimed: ReadonlySet<string>
): { kind: "one"; hit: PrebuyStxHit } | { kind: "none" } | { kind: "many"; hits: PrebuyStxHit[] } {
  const fresh = hits.filter((h) => {
    if (claimed.has(h.orderNumber)) return false;
    const t = h.purchaseDate ? new Date(h.purchaseDate).getTime() : NaN;
    return Number.isFinite(t) && t >= sinceMs - CLICK_SKEW_MS;
  });
  const unique = [...new Map(fresh.map((h) => [h.orderNumber, h])).values()];
  if (unique.length === 1) return { kind: "one", hit: unique[0]! };
  if (unique.length === 0) return { kind: "none" };
  return { kind: "many", hits: unique };
}

export function laneOfOrderNumber(orderNumber: string): "EXPRESS" | "STANDARD" {
  return orderNumber.startsWith("01-") ? "EXPRESS" : "STANDARD";
}

function lineItemGid(id: string | null): string | null {
  if (!id) return null;
  return id.startsWith("gid://") ? id : `gid://shopify/LineItem/${id.replace(/\D/g, "")}`;
}

async function link(job: RecoverJob, orderNumber: string, totalChf: number | null): Promise<string | null> {
  try {
    const gid = lineItemGid(job.lineItemId);
    const line = await loadShopifyLine(job.orderName, gid);
    const r = await linkStockxBuyToShopify({
      shopifyOrderId: line.shopifyOrderId || "",
      shopifyOrderName: job.orderName,
      shopifyLineItemId: gid || line.shopifyLineItemId || "",
      shopifyCreatedAt: line.createdAt,
      shopifyProductTitle: job.title,
      shopifySku: job.sku || null,
      shopifySizeEU: job.sizeEU || null,
      shopifyTotalPrice: Number(line.saleChf) || 0,
      shopifyCurrencyCode: "CHF",
      shopifyCustomerEmail: line.customerEmail ?? null,
      shopifyCustomerFirstName: line.customerFirstName ?? null,
      shopifyCustomerLastName: line.customerLastName ?? null,
      stockxOrderNumber: orderNumber,
      stockxProductName: job.title,
      stockxSizeEU: job.sizeEU || null,
      stockxSkuKey: job.sku || null,
      supplierCost: Number(totalChf) || 0,
      desiredLane: laneOfOrderNumber(orderNumber),
    });
    return r.ok ? null : String((r as { error?: unknown }).error ?? "link refused");
  } catch (e: any) {
    return String(e?.message || e).slice(0, 200);
  }
}

export async function recoverShopifyPaidNoNumber(
  job: RecoverJob,
  opts: { sinceMs: number; totalChf: number | null; claimed: ReadonlySet<string> },
  poll: { tries: number; everyMs: number } = { tries: 8, everyMs: 30_000 }
): Promise<ShopifyRecovery> {
  let readable = false;
  for (let i = 0; i < poll.tries; i += 1) {
    try {
      const hits = await findUnlinkedStockxMatches(
        {
          shopifyOrderName: job.orderName,
          shopifyOrderId: "",
          shopifyLineItemId: job.lineItemId ?? "",
          shopifyCreatedAt: new Date(job.createdAt).toISOString(),
          title: job.title,
          sku: job.sku,
          sizeEU: job.sizeEU,
          urlKeyHint: job.slug,
          gtin: job.gtin ?? null,
        },
        { forceRefresh: true }
      );
      readable = true;
      const pick = pickRecoveredBuy(hits, opts.sinceMs, opts.claimed);
      if (pick.kind === "one") {
        const orderNumber = pick.hit.orderNumber;
        const linkError = await link(job, orderNumber, opts.totalChf ?? pick.hit.amount);
        return { kind: "linked", orderNumber, lane: laneOfOrderNumber(orderNumber), via: "stockx", linkError };
      }
      if (pick.kind === "many") {
        return {
          kind: "parked",
          readable,
          detail: `plusieurs achats StockX possibles (${pick.hits.map((h) => h.orderNumber).join(", ")}) : à relier à la main`,
        };
      }
    } catch (e: any) {
      console.warn(`[STOCKX-BUYER] recover ${job.orderName} try ${i + 1}/${poll.tries}: ${e?.message || e}`);
    }
    if (i < poll.tries - 1) await new Promise((r) => setTimeout(r, poll.everyMs));
  }
  const mail = await waitForStockxConfirmationMail(job.title, opts.sinceMs, 4, 15_000, opts.claimed).catch(
    (e: Error) => ({ kind: "unavailable" as const, detail: e.message })
  );
  if (mail.kind === "found" && mail.orderNumber) {
    const linkError = await link(job, mail.orderNumber, opts.totalChf);
    return { kind: "linked", orderNumber: mail.orderNumber, lane: laneOfOrderNumber(mail.orderNumber), via: "gmail", linkError };
  }
  const where = readable ? "aucun achat dans l'historique StockX" : "historique StockX illisible";
  const gmail =
    mail.kind === "found"
      ? `mail de confirmation sans numéro (« ${mail.subject.slice(0, 80)} »)`
      : mail.kind === "none"
        ? "aucun mail de confirmation"
        : `Gmail indisponible (${mail.detail.slice(0, 60)})`;
  return { kind: "parked", readable, detail: `${where}, ${gmail}` };
}
