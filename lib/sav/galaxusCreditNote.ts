import { baseStyles } from "@/galaxus/documents/templates/styles";
import type { CreditNoteQuote, GalaxusFacts } from "./galaxusRules";

/**
 * The credit note (Gutschrift / avoir) we send Galaxus's accounting for units invoiced and never delivered.
 * Galaxus takes no credit note through EDI: a PDF mailed to accounting, deducted from a later payout.
 * Pure: HTML only (the route renders the PDF). Amounts come from the quote (lib/sav/galaxusRules.ts), never typed.
 */

export { CREDIT_NOTE_ACTION, GALAXUS_ACCOUNTING_EMAIL, SETTLED_MODE } from "./galaxusRules";

export type Supplier = { name: string; addressLines: string[]; phone: string; email: string; website: string; vatId: string };

/** GCN-<day of the agreement>-<Galaxus order id>: one number per agreement, the same at every download. */
export function creditNoteNumber(galaxusOrderId: string, approvedAt: Date): string {
  const d = approvedAt.toISOString().slice(0, 10).replace(/-/g, "");
  return `GCN-${d}-${galaxusOrderId}`;
}

/** What the agreement asked to Théo says, so he sees exactly what will be credited. */
export function creditNoteRequestText(f: Pick<GalaxusFacts, "orderNumber" | "galaxusOrderId">, q: CreditNoteQuote): string {
  const what = q.lines.map((l) => `${l.quantity} × ${l.title}${l.size ? ` (${l.size})` : ""} (${l.why})`).join(", ");
  const ship = q.shipping ? ", frais de port compris" : "";
  return `Note de crédit Galaxus ${f.galaxusOrderId} : ${what}${ship}. Total ${q.gross.toFixed(2)} CHF TTC${q.invoices.length ? `, facture ${q.invoices.join(", ")}` : ""}. À envoyer à la comptabilité Galaxus.`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const money = (n: number) => new Intl.NumberFormat("de-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
const fmtDate = (d: Date) => d.toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Zurich" });

export function creditNoteHtml(input: { number: string; date: Date; facts: Pick<GalaxusFacts, "orderNumber" | "galaxusOrderId">; quote: CreditNoteQuote; supplier: Supplier }): string {
  const { number, date, facts, quote, supplier } = input;
  const ref = facts.orderNumber !== facts.galaxusOrderId ? `${facts.galaxusOrderId} (sales order ${facts.orderNumber})` : facts.galaxusOrderId;
  const rows = quote.lines
    .map(
      (l) => `
    <tr>
      <td><strong>${esc(l.title)}${l.size ? ` (${esc(l.size)})` : ""}</strong>
        <div class="small muted">Order: ${esc(ref)}${l.invoice ? ` · Ref. invoice: ${esc(l.invoice)}` : ""}</div>
        <div class="small muted">Reason: ${l.why === "colis revenu chez nous" ? "parcel returned to sender" : "cancelled, not delivered"}</div></td>
      <td class="right nowrap">-${l.quantity}</td>
      <td class="right nowrap">${l.vatRate.toFixed(1)}%</td>
      <td class="right nowrap">-${money(l.unitNet)}</td>
      <td class="right nowrap">-${money(l.vat)}</td>
      <td class="right nowrap">-${money(l.net)}</td>
    </tr>`
    )
    .join("");
  const shipRow = quote.shipping
    ? `<tr><td><strong>Shipping</strong></td><td class="right nowrap">-1</td><td class="right nowrap">${(quote.shipping.net ? (quote.shipping.vat / quote.shipping.net) * 100 : 0).toFixed(1)}%</td><td class="right nowrap">-${money(quote.shipping.net)}</td><td class="right nowrap">-${money(quote.shipping.vat)}</td><td class="right nowrap">-${money(quote.shipping.net)}</td></tr>`
    : "";
  const sup = [supplier.phone ? `Phone: ${esc(supplier.phone)}` : "", supplier.email ? `Email: ${esc(supplier.email)}` : "", supplier.website ? esc(supplier.website) : "", supplier.vatId ? `<strong>VAT/UID:</strong> ${esc(supplier.vatId)}` : ""].filter(Boolean).join("<br>");
  return `<!doctype html>
<html><head><meta charset="utf-8" /><style>${baseStyles}</style></head>
<body>
  <div class="row mb16">
    <div class="col">
      <div class="muted small mb8"><strong>Invoice address</strong></div>
      <div class="box"><div><strong>Digitec Galaxus AG</strong></div>
        <div class="small">Accounting<br>Pfingstweidstrasse 60b<br>8005 Zürich<br>Switzerland</div>
        <div class="small">VAT/UID: CHE-109.049.266 MWST</div></div>
    </div>
    <div class="col">
      <div class="muted small mb8"><strong>Supplier (Invoicing party)</strong></div>
      <div class="box"><div><strong>${esc(supplier.name)}</strong></div>
        <div class="small">${supplier.addressLines.map(esc).join("<br>")}</div>
        <div class="small">${sup}</div></div>
    </div>
  </div>
  <div class="row mb12">
    <div class="col"><div class="title">Credit note / Gutschrift</div>
      <div class="small muted" style="margin-top:6px">Order ${esc(ref)}${quote.invoices.length ? ` · invoice ${esc(quote.invoices.join(", "))}` : ""}</div></div>
    <div class="col right">
      <div><strong>Credit note no.:</strong> ${esc(number)}</div>
      <div><strong>Date:</strong> ${fmtDate(date)}</div>
      <div><strong>Currency:</strong> CHF</div>
    </div>
  </div>
  <div class="hr"></div>
  <table class="mb16">
    <thead><tr><th>Description</th><th class="right">Quantity</th><th class="right">VAT rate</th><th class="right">Net price/unit (CHF)</th><th class="right">VAT (CHF)</th><th class="right">Net sum (CHF)</th></tr></thead>
    <tbody>${rows}${shipRow}</tbody>
  </table>
  <table class="totals">
    <tr><td class="label right"><strong>Subtotal credit (CHF):</strong></td><td class="right nowrap">-${money(quote.net)}</td></tr>
    <tr><td class="label right"><strong>Total VAT (CHF):</strong></td><td class="right nowrap">-${money(quote.vat)}</td></tr>
    <tr><td class="label right strong"><strong>Total gross credit (CHF):</strong></td><td class="right nowrap strong"><strong>-${money(quote.gross)}</strong></td></tr>
  </table>
  <div class="footer" style="margin-top:24px">
    <div class="mb8">Please deduct <strong>CHF ${money(quote.gross)}</strong> from the next payout${quote.invoices.length ? ` and settle it against invoice ${esc(quote.invoices.join(", "))}` : ""}.</div>
  </div>
</body></html>`;
}
