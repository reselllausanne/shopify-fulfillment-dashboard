import { adminStockxCheckoutUrl } from "@/lib/stockxAutoCheckout/emailNeedsHuman";
import { formatFrDate } from "@/lib/stockxDelayRebuy/eta";
import {
  buildCustomerNarrative,
  fmtPct,
  type CustomerNarrative,
} from "@/lib/stockxDelayRebuy/narratives";
import type { DelayNarrativeKind, DelayRebuyCase } from "@/lib/stockxDelayRebuy/types";
import { chromeCopy, money, titleWithoutSize } from "@/app/lib/mailer/templates/copy";
import { renderMailHtml, renderMailText, type MailDoc } from "@/app/lib/mailer/templates/mailLayout";

export function activeStepIndexFromLabel(label: string, steps: readonly string[] = []): 1 | 2 | 3 | 4 {
  const idx = steps.indexOf(label);
  if (idx < 0) return 1;
  return (idx + 1) as 1 | 2 | 3 | 4;
}

/**
 * Customer mail for a delay, a seller change, a cancelled buy or a refund, as data for the shared layout
 * (app/lib/mailer/templates/mailLayout.ts): greeting, one-line status, date band, order summary, short body.
 */
export function buildDelayMailDoc(c: DelayRebuyCase, narrative: CustomerNarrative): MailDoc {
  const chrome = chromeCopy(narrative.language);
  const refunded = narrative.kind === "CANCEL_REFUNDED";
  return {
    lang: narrative.language,
    subject: narrative.subject,
    preheader: `${narrative.statusLine} ${narrative.etaLabel} : ${narrative.etaLine}`,
    orderName: c.shopifyOrderName,
    greeting: narrative.greeting,
    headline: narrative.headline,
    lead: narrative.statusLine,
    band: { label: narrative.etaLabel, value: narrative.etaLine },
    // A refund has no parcel to follow: the four-step tracker would say the check is in progress.
    tracker: refunded
      ? null
      : { steps: chrome.steps, active: activeStepIndexFromLabel(narrative.activeStepLabel, chrome.steps) },
    product: {
      title: titleWithoutSize(c.productTitle, c.sizeEU),
      imageUrl: c.imageUrl,
      rows: [
        [chrome.styleId, c.sku || ""],
        [chrome.size, c.sizeEU || ""],
        [chrome.orderNumber, c.shopifyOrderName],
        [chrome.delivery, narrative.shippingLabel],
        [chrome.price, money(c.saleChf)],
      ],
    },
    paragraphs: narrative.bodyParagraphs,
    code: narrative.promo
      ? { label: narrative.promo.label, value: narrative.promo.code, hint: narrative.promo.hint }
      : null,
    next: narrative.nextLines.length ? { title: chrome.nextTitle, lines: narrative.nextLines } : null,
    reassurance: !refunded,
  };
}

export function buildClientPreviewHtml(c: DelayRebuyCase, narrative: CustomerNarrative): string {
  return renderMailHtml(buildDelayMailDoc(c, narrative));
}

export function buildClientPreviewText(
  c: DelayRebuyCase,
  narrative: CustomerNarrative,
  opts?: { forCustomer?: boolean }
): string {
  const text = renderMailText(buildDelayMailDoc(c, narrative));
  return opts?.forCustomer ? text : `${text}\n\n(aperçu client, pas envoyé au client)`;
}

export function buildOpsDelayText(c: DelayRebuyCase): string {
  return [
    `[OPS] RETARD détecté — ${c.shopifyOrderName}`,
    "",
    `STX: ${c.stockxOrderNumber || "—"} · status=${c.stockxStatus || "—"}`,
    `Produit: ${c.productTitle}`,
    `SKU: ${c.sku || "—"} · EU ${c.sizeEU || "—"} · sale ${c.saleChf.toFixed(2)} CHF`,
    `ETA fin: ${c.etaEnd ? formatFrDate(c.etaEnd) : "—"} · jours late: ${c.daysPastEta ?? "—"}`,
    `Lane rebuy: ${c.rebuyLane}`,
    "",
    "Action: mail client SUPPLIER_CHANGE_DELAY (preview) puis évaluer cancel/rebuy.",
    `Admin: ${adminStockxCheckoutUrl(c.shopifyOrderName, c.shopifyLineItemId)}`,
  ].join("\n");
}

export function buildOpsBuyText(c: DelayRebuyCase): string {
  const p = c.precheck;
  return [
    `[OPS] BUY / REBUY — ${c.shopifyOrderName}`,
    "",
    `STX actuel: ${c.stockxOrderNumber || "—"} (${c.stockxStatus || "—"})`,
    `Produit: ${c.productTitle}`,
    `SKU: ${c.sku || "—"} · EU ${c.sizeEU || "—"} · US ${c.sizeUS || "—"}`,
    `Sale: ${c.saleChf.toFixed(2)} CHF · Lane: ${c.rebuyLane}`,
    "",
    "—— KickDB / SupplierVariant precheck (DB, SSE stockx:ch) ——",
    `status: ${p.status}`,
    `stock: ${p.stock}`,
    `expectedBuyChf: ${p.expectedBuyChf ?? "n/a"}`,
    `marginPct: ${fmtPct(p.marginPct)}`,
    `supplierVariantId: ${p.supplierVariantId || "—"}`,
    `detail: ${p.detail}`,
    "",
    `Slug: ${c.slug || "—"}`,
    `Checkout /buy/: ${c.stockxCheckoutUrl || "—"}`,
    `PDP: ${c.stockxPdpUrl || "—"}`,
    `Admin: ${adminStockxCheckoutUrl(c.shopifyOrderName, c.shopifyLineItemId)}`,
    "",
    `ETA rebuy (${c.rebuyLane}): ${formatFrDate(c.rebuyEtaStart)} – ${formatFrDate(c.rebuyEtaEnd)}`,
    p.status === "buyable"
      ? "→ BUYABLE: prochain step = buy auto (pas encore branché)."
      : "→ PAS buyable auto: check détail / marge / stock.",
  ].join("\n");
}

export function clientMailBundle(c: DelayRebuyCase, kind: DelayNarrativeKind) {
  const narrative = buildCustomerNarrative(c, kind);
  return {
    narrative,
    subject: `[PREVIEW CLIENT] ${narrative.subject}`,
    text: buildClientPreviewText(c, narrative),
    html: buildClientPreviewHtml(c, narrative),
  };
}
