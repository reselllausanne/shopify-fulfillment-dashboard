import { toCsv } from "./csv";
import { maskIban } from "./iban";
import { formatChf, rappenToDecimal, sumRappen } from "./money";
import type { LedgerKind, PayoutStatus } from "./types";

/**
 * Statements. PURE: ledger entries in, a statement (lines + totals) out, then rendered as printable HTML (French) or CSV.
 *
 *   payout statement   one payout: the sales it pays, one line per pair, totals that equal the payout amount
 *   account statement  any date range: every ledger movement with its running balance
 */

export type StatementEntry = {
  id: string;
  kind: LedgerKind;
  amountRappen: number;
  occurredAt: Date;
  createdAt: Date;
  orderRef: string | null;
  channel: string | null;
  productName: string | null;
  sizeLabel: string | null;
  labelCode: string | null;
  salePriceRappen: number | null;
  saleAllocationId: string | null;
  note: string | null;
  vatRateBp: number;
  priceBasis: string | null;
};

export type StatementLine = {
  key: string;
  date: Date;
  orderRef: string | null;
  productName: string | null;
  sizeLabel: string | null;
  labelCode: string | null;
  /** SALE entries (what the depositor asked for the pair). */
  saleRappen: number;
  /** COMMISSION entries (negative). */
  commissionRappen: number;
  /** FEE entries (negative). */
  feesRappen: number;
  /** RETURN_REVERSAL and ADJUSTMENT entries. */
  otherRappen: number;
  netRappen: number;
  note: string | null;
};

export type StatementTotals = {
  saleRappen: number;
  commissionRappen: number;
  feesRappen: number;
  otherRappen: number;
  netRappen: number;
  lineCount: number;
};

export type PayoutStatementHeader = {
  partnerName: string;
  partnerKey: string | null;
  statementNumber: string;
  status: PayoutStatus;
  createdAt: Date;
  periodStart: Date | null;
  periodEnd: Date;
  ibanMasked: string;
  accountHolder: string;
  amountRappen: number;
  bankReference: string | null;
  paidAt: Date | null;
  /** VAT on commission and fees shown as a note when an agreement applied one. */
  vatRateBp: number;
  priceBasis: string | null;
};

export type PayoutStatement = { header: PayoutStatementHeader; lines: StatementLine[]; totals: StatementTotals; consistent: boolean };

export function buildPayoutStatement(input: {
  partnerName: string;
  partnerKey?: string | null;
  payout: {
    statementNumber: string;
    status: PayoutStatus;
    createdAt: Date;
    periodEnd: Date;
    amountRappen: number;
    ibanSnapshot: string;
    holderSnapshot: string;
    bankReference: string | null;
    paidAt: Date | null;
  };
  entries: StatementEntry[];
}): PayoutStatement {
  const byKey = new Map<string, StatementLine>();
  for (const e of input.entries) {
    const key = e.saleAllocationId ?? e.id;
    let line = byKey.get(key);
    if (!line) {
      line = {
        key,
        date: e.occurredAt,
        orderRef: e.orderRef,
        productName: e.productName,
        sizeLabel: e.sizeLabel,
        labelCode: e.labelCode,
        saleRappen: 0,
        commissionRappen: 0,
        feesRappen: 0,
        otherRappen: 0,
        netRappen: 0,
        note: e.saleAllocationId ? null : e.note,
      };
      byKey.set(key, line);
    }
    if (e.kind === "SALE") line.saleRappen += e.amountRappen;
    else if (e.kind === "COMMISSION") line.commissionRappen += e.amountRappen;
    else if (e.kind === "FEE") line.feesRappen += e.amountRappen;
    else line.otherRappen += e.amountRappen;
    line.netRappen += e.amountRappen;
    if (e.occurredAt.getTime() < line.date.getTime()) line.date = e.occurredAt;
  }
  const lines = [...byKey.values()].sort((a, b) => a.date.getTime() - b.date.getTime() || String(a.orderRef).localeCompare(String(b.orderRef)) || a.key.localeCompare(b.key));
  const totals: StatementTotals = {
    saleRappen: sumRappen(lines.map((l) => l.saleRappen)),
    commissionRappen: sumRappen(lines.map((l) => l.commissionRappen)),
    feesRappen: sumRappen(lines.map((l) => l.feesRappen)),
    otherRappen: sumRappen(lines.map((l) => l.otherRappen)),
    netRappen: sumRappen(lines.map((l) => l.netRappen)),
    lineCount: lines.length,
  };
  const dates = input.entries.map((e) => e.occurredAt.getTime());
  return {
    header: {
      partnerName: input.partnerName,
      partnerKey: input.partnerKey ?? null,
      statementNumber: input.payout.statementNumber,
      status: input.payout.status,
      createdAt: input.payout.createdAt,
      periodStart: dates.length ? new Date(Math.min(...dates)) : null,
      periodEnd: input.payout.periodEnd,
      ibanMasked: maskIban(input.payout.ibanSnapshot),
      accountHolder: input.payout.holderSnapshot,
      amountRappen: input.payout.amountRappen,
      bankReference: input.payout.bankReference,
      paidAt: input.payout.paidAt,
      vatRateBp: Math.max(0, ...input.entries.map((e) => e.vatRateBp)),
      priceBasis: input.entries.find((e) => e.priceBasis)?.priceBasis ?? null,
    },
    lines,
    totals,
    // The statement must add up to the payout it documents.
    consistent: totals.netRappen === input.payout.amountRappen,
  };
}

// ───────────── account statement ─────────────

export type AccountLine = {
  id: string;
  date: Date;
  kind: LedgerKind;
  label: string;
  orderRef: string | null;
  productName: string | null;
  sizeLabel: string | null;
  amountRappen: number;
  balanceRappen: number;
};

export type AccountStatement = {
  partnerName: string;
  from: Date;
  to: Date;
  openingRappen: number;
  creditsRappen: number;
  debitsRappen: number;
  closingRappen: number;
  lines: AccountLine[];
  truncated: boolean;
};

export const KIND_LABELS: Record<LedgerKind, string> = {
  SALE: "Vente",
  COMMISSION: "Commission",
  FEE: "Frais",
  RETURN_REVERSAL: "Retour",
  ADJUSTMENT: "Ajustement",
  PAYOUT: "Versement",
  PAYOUT_REVERSAL: "Versement annulé",
};

/** Entries must be those of the range, in creation order; `openingRappen` is the balance just before the first. */
export function buildAccountStatement(input: {
  partnerName: string;
  from: Date;
  to: Date;
  openingRappen: number;
  entries: Pick<StatementEntry, "id" | "kind" | "amountRappen" | "createdAt" | "orderRef" | "productName" | "sizeLabel" | "note">[];
  truncated?: boolean;
}): AccountStatement {
  let running = input.openingRappen;
  let credits = 0;
  let debits = 0;
  const lines = input.entries.map((e): AccountLine => {
    running += e.amountRappen;
    if (e.amountRappen >= 0) credits += e.amountRappen;
    else debits += e.amountRappen;
    return {
      id: e.id,
      date: e.createdAt,
      kind: e.kind,
      label: e.note && (e.kind === "ADJUSTMENT" || e.kind === "PAYOUT" || e.kind === "PAYOUT_REVERSAL") ? `${KIND_LABELS[e.kind]} : ${e.note}` : KIND_LABELS[e.kind],
      orderRef: e.orderRef,
      productName: e.productName,
      sizeLabel: e.sizeLabel,
      amountRappen: e.amountRappen,
      balanceRappen: running,
    };
  });
  return {
    partnerName: input.partnerName,
    from: input.from,
    to: input.to,
    openingRappen: input.openingRappen,
    creditsRappen: credits,
    debitsRappen: debits,
    closingRappen: running,
    lines,
    truncated: Boolean(input.truncated),
  };
}

// ───────────── rendering ─────────────

const dayFmt = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
const dayTimeFmt = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
export const fmtDay = (d: Date | null) => (d ? dayFmt.format(d) : "");
export const fmtDayTime = (d: Date | null) => (d ? dayTimeFmt.format(d) : "");

export const escapeHtml = (v: unknown) =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const STATUS_LABELS: Record<PayoutStatus, string> = {
  DRAFT: "Brouillon",
  APPROVED: "Approuvé",
  SENT: "Envoyé à la banque",
  PAID: "Payé",
  FAILED: "Échoué",
  CANCELLED: "Annulé",
};
export const statusLabel = (s: PayoutStatus) => STATUS_LABELS[s] ?? s;

const PAGE_CSS = `
  *{box-sizing:border-box}body{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#141a16;margin:0;padding:32px;background:#fff}
  h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;margin:24px 0 8px}.muted{color:#56615a}
  dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:16px 0}dt{color:#56615a}dd{margin:0}
  table{width:100%;border-collapse:collapse;margin-top:8px}th,td{padding:6px 8px;border-bottom:1px solid #e7e9e7;text-align:left;vertical-align:top}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#56615a;background:#fafbfa}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  tfoot td{font-weight:600;border-top:2px solid #141a16;border-bottom:0}.neg{color:#b42318}.warn{margin-top:12px;padding:8px 12px;border:1px solid #fbebc8;background:#fef9e9;color:#8a5a00;border-radius:6px}
  table.parties{margin:16px 0 0}table.parties td{border:0;padding:0 24px 0 0;width:50%}
  @media print{body{padding:0}a{color:inherit;text-decoration:none}}
`;

function page(title: string, body: string): string {
  return `<!doctype html>\n<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style></head><body>${body}</body></html>`;
}

const money = (n: number) => `<span class="${n < 0 ? "neg" : ""}">${formatChf(n)}</span>`;

export function renderPayoutStatementHtml(s: PayoutStatement): string {
  const h = s.header;
  const rows = s.lines
    .map(
      (l) => `<tr><td>${fmtDay(l.date)}</td><td>${escapeHtml(l.orderRef ?? "")}</td><td>${escapeHtml(l.productName ?? l.note ?? "")}</td><td>${escapeHtml(l.sizeLabel ?? "")}</td><td>${escapeHtml(l.labelCode ?? "")}</td><td class="n">${l.saleRappen ? money(l.saleRappen) : ""}</td><td class="n">${l.commissionRappen ? money(l.commissionRappen) : ""}</td><td class="n">${l.feesRappen ? money(l.feesRappen) : ""}</td><td class="n">${l.otherRappen ? money(l.otherRappen) : ""}</td><td class="n">${money(l.netRappen)}</td></tr>`
    )
    .join("");
  const basis = h.priceBasis === "EX_VAT" ? "hors TVA" : h.priceBasis === "INC_VAT" ? "TVA comprise" : null;
  const body = `
    <h1>Relevé de versement ${escapeHtml(h.statementNumber)}</h1>
    <div class="muted">${escapeHtml(statusLabel(h.status))}</div>
    <dl>
      <dt>Partenaire</dt><dd>${escapeHtml(h.partnerName)}</dd>
      <dt>Période</dt><dd>${h.periodStart ? `${fmtDay(h.periodStart)} au ` : "jusqu'au "}${fmtDay(h.periodEnd)}</dd>
      <dt>Établi le</dt><dd>${fmtDayTime(h.createdAt)}</dd>
      <dt>Bénéficiaire</dt><dd>${escapeHtml(h.accountHolder)}</dd>
      <dt>IBAN</dt><dd>${escapeHtml(h.ibanMasked)}</dd>
      <dt>Montant versé</dt><dd><strong>CHF ${formatChf(h.amountRappen)}</strong></dd>
      ${h.bankReference ? `<dt>Référence bancaire</dt><dd>${escapeHtml(h.bankReference)}${h.paidAt ? ` (payé le ${fmtDay(h.paidAt)})` : ""}</dd>` : ""}
      ${basis ? `<dt>Prix de vente</dt><dd>${basis}</dd>` : ""}
    </dl>
    <table>
      <thead><tr><th>Date</th><th>Commande</th><th>Produit</th><th>Pointure</th><th>Étiquette</th><th class="n">Prix de vente</th><th class="n">Commission</th><th class="n">Frais</th><th class="n">Retours, ajust.</th><th class="n">Net</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="10" class="muted">Aucune ligne.</td></tr>`}</tbody>
      <tfoot><tr><td colspan="5">Total (${s.totals.lineCount} ${s.totals.lineCount > 1 ? "lignes" : "ligne"})</td><td class="n">${formatChf(s.totals.saleRappen)}</td><td class="n">${formatChf(s.totals.commissionRappen)}</td><td class="n">${formatChf(s.totals.feesRappen)}</td><td class="n">${formatChf(s.totals.otherRappen)}</td><td class="n">${formatChf(s.totals.netRappen)}</td></tr></tfoot>
    </table>
    ${h.vatRateBp > 0 ? `<p class="muted">Commission et frais : TVA de ${escapeHtml(formatChf(h.vatRateBp))}&nbsp;% comprise.</p>` : ""}
    ${s.consistent ? "" : `<div class="warn">Le total des lignes (CHF ${formatChf(s.totals.netRappen)}) ne correspond pas au montant du versement : contactez-nous.</div>`}
    <p class="muted">Montants en francs suisses.</p>`;
  return page(`Relevé ${h.statementNumber}`, body);
}

export function payoutStatementCsv(s: PayoutStatement): string {
  const rows = s.lines.map((l) => [
    fmtDay(l.date),
    l.orderRef ?? "",
    l.productName ?? l.note ?? "",
    l.sizeLabel ?? "",
    l.labelCode ?? "",
    { n: rappenToDecimal(l.saleRappen) },
    { n: rappenToDecimal(l.commissionRappen) },
    { n: rappenToDecimal(l.feesRappen) },
    { n: rappenToDecimal(l.otherRappen) },
    { n: rappenToDecimal(l.netRappen) },
  ]);
  rows.push([`Total ${s.header.statementNumber}`, "", "", "", "", { n: rappenToDecimal(s.totals.saleRappen) }, { n: rappenToDecimal(s.totals.commissionRappen) }, { n: rappenToDecimal(s.totals.feesRappen) }, { n: rappenToDecimal(s.totals.otherRappen) }, { n: rappenToDecimal(s.totals.netRappen) }]);
  return toCsv(["Date", "Commande", "Produit", "Pointure", "Étiquette", "Prix de vente", "Commission", "Frais", "Retours et ajustements", "Net"], rows);
}

export function renderAccountStatementHtml(s: AccountStatement): string {
  const rows = s.lines
    .map(
      (l) => `<tr><td>${fmtDayTime(l.date)}</td><td>${escapeHtml(l.label)}</td><td>${escapeHtml(l.orderRef ?? "")}</td><td>${escapeHtml([l.productName, l.sizeLabel].filter(Boolean).join(" · "))}</td><td class="n">${money(l.amountRappen)}</td><td class="n">${formatChf(l.balanceRappen)}</td></tr>`
    )
    .join("");
  const body = `
    <h1>Relevé de compte</h1>
    <dl>
      <dt>Partenaire</dt><dd>${escapeHtml(s.partnerName)}</dd>
      <dt>Période</dt><dd>${fmtDay(s.from)} au ${fmtDay(s.to)}</dd>
      <dt>Solde d'ouverture</dt><dd>CHF ${formatChf(s.openingRappen)}</dd>
      <dt>Crédits</dt><dd>CHF ${formatChf(s.creditsRappen)}</dd>
      <dt>Débits</dt><dd>CHF ${formatChf(s.debitsRappen)}</dd>
      <dt>Solde de clôture</dt><dd><strong>CHF ${formatChf(s.closingRappen)}</strong></dd>
    </dl>
    <table>
      <thead><tr><th>Date</th><th>Opération</th><th>Commande</th><th>Produit</th><th class="n">Montant</th><th class="n">Solde</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6" class="muted">Aucun mouvement sur la période.</td></tr>`}</tbody>
    </table>
    ${s.truncated ? `<div class="warn">La liste est tronquée : réduisez la période pour tout voir.</div>` : ""}
    <p class="muted">Le solde comprend les ventes encore dans le délai de retour. Montants en francs suisses.</p>`;
  return page(`Relevé de compte ${s.partnerName}`, body);
}

export function accountStatementCsv(s: AccountStatement): string {
  return toCsv(
    ["Date", "Opération", "Commande", "Produit", "Pointure", "Montant", "Solde"],
    [
      ["", "Solde d'ouverture", "", "", "", "", { n: rappenToDecimal(s.openingRappen) }],
      ...s.lines.map((l) => [fmtDayTime(l.date), l.label, l.orderRef ?? "", l.productName ?? "", l.sizeLabel ?? "", { n: rappenToDecimal(l.amountRappen) }, { n: rappenToDecimal(l.balanceRappen) }]),
      ["", "Solde de clôture", "", "", "", "", { n: rappenToDecimal(s.closingRappen) }],
    ]
  );
}


// ───────────────────────────── Invoice written by the depositor ─────────────────────────────

/** Who issues the invoice (the depositor, from his payout profile) and who receives it (us). */
export type InvoiceParties = {
  issuer: { name: string; addressLines: string[]; iban: string | null; bic: string | null; accountHolder: string | null; vatNumber: string | null };
  recipient: { name: string; addressLines: string[] };
};

/**
 * The depositor's invoice to us for one payout: the same lines as the payout statement, presented as an invoice he
 * sends (his name, his address, his IBAN), for the amount of the payout. Generated by him from the portal; nothing
 * is stored. Numbered after the statement (`F-2026-000123`), so one payout = one invoice.
 */
export function renderPartnerInvoiceHtml(s: PayoutStatement, parties: InvoiceParties, now: Date = new Date()): string {
  const h = s.header;
  const rows = s.lines
    .map(
      (l) =>
        `<tr><td>${fmtDay(l.date)}</td><td>${escapeHtml(l.orderRef ?? "")}</td><td>${escapeHtml(l.productName ?? l.note ?? "")}</td><td>${escapeHtml(l.sizeLabel ?? "")}</td><td>${escapeHtml(l.labelCode ?? "")}</td><td class="n">${l.saleRappen ? money(l.saleRappen) : ""}</td><td class="n">${l.commissionRappen + l.feesRappen ? money(l.commissionRappen + l.feesRappen) : ""}</td><td class="n">${l.otherRappen ? money(l.otherRappen) : ""}</td><td class="n">${money(l.netRappen)}</td></tr>`
    )
    .join("");
  const addr = (lines: string[]) => lines.filter((x) => x && x.trim()).map((x) => escapeHtml(x)).join("<br>");
  const paid = h.status === "PAID" && h.paidAt;
  const body = `
    <h1>Facture F-${escapeHtml(h.statementNumber)}</h1>
    <div class="muted">${paid ? `Réglée le ${fmtDay(h.paidAt)}${h.bankReference ? ` (réf. ${escapeHtml(h.bankReference)})` : ""}` : "À régler par virement bancaire"}</div>
    <table class="parties"><tr>
      <td><div class="muted">Émetteur</div><strong>${escapeHtml(parties.issuer.name)}</strong><br>${addr(parties.issuer.addressLines)}${parties.issuer.vatNumber ? `<br>N° TVA ${escapeHtml(parties.issuer.vatNumber)}` : ""}</td>
      <td><div class="muted">Destinataire</div><strong>${escapeHtml(parties.recipient.name)}</strong><br>${addr(parties.recipient.addressLines)}</td>
    </tr></table>
    <dl>
      <dt>Date de facture</dt><dd>${fmtDay(now)}</dd>
      <dt>Objet</dt><dd>Vente de paires en dépôt, relevé de versement ${escapeHtml(h.statementNumber)}, ${h.periodStart ? `du ${fmtDay(h.periodStart)} ` : ""}au ${fmtDay(h.periodEnd)}</dd>
      <dt>Montant à payer</dt><dd><strong>CHF ${formatChf(h.amountRappen)}</strong></dd>
      ${parties.issuer.iban ? `<dt>IBAN</dt><dd>${escapeHtml(parties.issuer.iban)}${parties.issuer.bic ? ` · BIC ${escapeHtml(parties.issuer.bic)}` : ""}</dd>` : ""}
      ${parties.issuer.accountHolder ? `<dt>Titulaire du compte</dt><dd>${escapeHtml(parties.issuer.accountHolder)}</dd>` : ""}
    </dl>
    <table>
      <thead><tr><th>Date</th><th>Commande</th><th>Produit</th><th>Pointure</th><th>Étiquette</th><th class="n">Prix de vente</th><th class="n">Commission et frais</th><th class="n">Retours, ajust.</th><th class="n">Net</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="9" class="muted">Aucune ligne.</td></tr>`}</tbody>
      <tfoot><tr><td colspan="5">Total (${s.totals.lineCount} ${s.totals.lineCount > 1 ? "paires" : "paire"})</td><td class="n">${formatChf(s.totals.saleRappen)}</td><td class="n">${formatChf(s.totals.commissionRappen + s.totals.feesRappen)}</td><td class="n">${formatChf(s.totals.otherRappen)}</td><td class="n"><strong>${formatChf(s.totals.netRappen)}</strong></td></tr></tfoot>
    </table>
    ${s.consistent ? "" : `<div class="warn">Le total des lignes (CHF ${formatChf(s.totals.netRappen)}) ne correspond pas au montant du versement : contactez-nous avant d'envoyer cette facture.</div>`}
    <p class="muted">Montants en francs suisses. Facture établie par le déposant depuis son relevé de versement ; l'impression du navigateur donne le PDF.</p>`;
  return page(`Facture F-${h.statementNumber}`, body);
}
