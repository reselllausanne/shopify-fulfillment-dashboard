import { describe, expect, it } from "vitest";
import { toCsv } from "../csv";
import { MemoryLedger, T0, facts, terms } from "./fixtures";
import { computeReversalEntries, computeSaleEntries } from "../engine";
import {
  accountStatementCsv,
  buildAccountStatement,
  buildPayoutStatement,
  escapeHtml,
  payoutStatementCsv,
  renderAccountStatementHtml,
  renderPayoutStatementHtml,
  type StatementEntry,
} from "../statements";
import type { LedgerEntryRow } from "../types";

function toStatementEntry(r: LedgerEntryRow): StatementEntry {
  return {
    id: r.id,
    kind: r.kind,
    amountRappen: r.amountRappen,
    occurredAt: r.occurredAt,
    createdAt: r.createdAt,
    orderRef: r.orderRef,
    channel: r.channel,
    productName: r.productName,
    sizeLabel: r.sizeLabel,
    labelCode: r.labelCode,
    salePriceRappen: r.salePriceRappen,
    saleAllocationId: r.saleAllocationId,
    note: r.note,
    vatRateBp: Number((r.termsSnapshot as any)?.commissionVatRateBp ?? 0),
    priceBasis: (r.termsSnapshot as any)?.priceBasis ?? null,
  };
}

function ledgerWithSales() {
  const ledger = new MemoryLedger();
  for (const [id, price, order, name] of [["al1", 15000, "#1001", "Nike Dunk Low"], ["al2", 8000, "#1002", "<b>Adidas</b> Samba"], ["al3", 5000, "#1003", "=cmd|' /C calc'!A0"]] as const) {
    const r = computeSaleEntries(facts({ allocationId: id, salePriceRappen: price, orderRef: order, productName: name }), terms({ handlingFeeRappen: 100 }));
    if (!r.ok) throw new Error("skip");
    ledger.insert(r.entries);
  }
  return ledger;
}

const payoutHeader = (amountRappen: number) => ({
  statementNumber: "2026-000007",
  status: "PAID" as const,
  createdAt: new Date("2026-12-15T09:00:00Z"),
  periodEnd: new Date("2026-12-15T00:00:00Z"),
  amountRappen,
  ibanSnapshot: "CH9300762011623852957",
  holderSnapshot: "Sneakers SA",
  bankReference: "BANK-REF-77",
  paidAt: new Date("2026-12-16T09:00:00Z"),
});

describe("payout statement", () => {
  const ledger = ledgerWithSales();
  const entries = ledger.rows.map(toStatementEntry);
  const total = ledger.balance(); // 28000 - 2800 - 300
  const s = buildPayoutStatement({ partnerName: "Sneakers SA", partnerKey: "SNK", payout: payoutHeader(total), entries });

  it("one line per pair, totals that add up to the payout", () => {
    expect(s.lines).toHaveLength(3);
    expect(s.totals).toMatchObject({ saleRappen: 28000, commissionRappen: -2800, feesRappen: -300, otherRappen: 0, netRappen: 24900, lineCount: 3 });
    expect(total).toBe(24900);
    expect(s.consistent).toBe(true);
    expect(s.lines.map((l) => l.netRappen)).toEqual([13400, 7100, 4400]); // by date, then order number
    expect(s.lines.reduce((sum, l) => sum + l.netRappen, 0)).toBe(s.totals.netRappen);
  });

  it("flags a statement that does not match the payout amount", () => {
    expect(buildPayoutStatement({ partnerName: "x", payout: payoutHeader(total + 1), entries }).consistent).toBe(false);
  });

  it("a return on a sale shows on the same line", () => {
    const l2 = new MemoryLedger();
    const r = computeSaleEntries(facts(), terms());
    if (!r.ok) throw new Error("skip");
    l2.insert(r.entries);
    l2.insert(computeReversalEntries({ allocationId: "al1", originals: l2.forAllocation("al1"), lockedIds: new Set(), returnedAt: T0, now: T0, returnKind: null }));
    const st = buildPayoutStatement({ partnerName: "x", payout: payoutHeader(0), entries: l2.rows.map(toStatementEntry) });
    expect(st.lines).toHaveLength(1);
    expect(st.lines[0]).toMatchObject({ saleRappen: 15000, commissionRappen: -1500, otherRappen: -13500, netRappen: 0 });
    expect(st.consistent).toBe(true);
  });

  it("masks the IBAN everywhere", () => {
    expect(s.header.ibanMasked).not.toContain("0076");
    const html = renderPayoutStatementHtml(s);
    expect(html).not.toContain("CH9300762011623852957");
    expect(html).not.toContain("0076 2011");
    expect(html).toContain("CH93");
    expect(payoutStatementCsv(s)).not.toContain("CH9300762011623852957");
  });

  it("prints a French, escaped, printable page with the numbers", () => {
    const html = renderPayoutStatementHtml(s);
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain("Relevé de versement 2026-000007");
    expect(html).toContain("BANK-REF-77");
    expect(html).toContain("249.00");
    expect(html).toContain("&lt;b&gt;Adidas&lt;/b&gt;");
    expect(html).not.toContain("<b>Adidas</b>");
    expect(html).toContain("@media print");
  });

  it("csv: separator, BOM, totals row, no formula", () => {
    const csv = payoutStatementCsv(s);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines).toHaveLength(1 + 3 + 1);
    expect(lines[0].split(";")).toHaveLength(10);
    expect(lines.at(-1)).toContain("Total 2026-000007");
    expect(lines.at(-1)!.split(";").at(-1)).toBe("249.00");
    expect(csv).toContain("'=cmd");
  });
});

describe("account statement", () => {
  const ledger = ledgerWithSales();
  const entries = ledger.rows.map((r, i) => ({ ...toStatementEntry(r), createdAt: new Date(T0.getTime() + i * 1000) }));

  it("running balance from the opening balance to the closing balance", () => {
    const a = buildAccountStatement({ partnerName: "Sneakers SA", from: T0, to: new Date(T0.getTime() + 86_400_000), openingRappen: 1000, entries });
    expect(a.openingRappen).toBe(1000);
    expect(a.lines[0].balanceRappen).toBe(1000 + entries[0].amountRappen);
    expect(a.closingRappen).toBe(1000 + ledger.balance());
    expect(a.lines.at(-1)!.balanceRappen).toBe(a.closingRappen);
    expect(a.creditsRappen + a.debitsRappen).toBe(ledger.balance());
    expect(a.creditsRappen).toBe(28000);
    expect(a.debitsRappen).toBe(-3100);
  });

  it("an empty range keeps the opening balance", () => {
    const a = buildAccountStatement({ partnerName: "x", from: T0, to: T0, openingRappen: 4200, entries: [] });
    expect(a.closingRappen).toBe(4200);
    expect(renderAccountStatementHtml(a)).toContain("Aucun mouvement");
  });

  it("labels payouts and adjustments with their note, renders HTML and CSV", () => {
    const e: StatementEntry[] = [
      { ...entries[0], id: "p1", kind: "PAYOUT", amountRappen: -5000, note: "2026-000007", saleAllocationId: null },
      { ...entries[0], id: "a1", kind: "ADJUSTMENT", amountRappen: 300, note: "Geste commercial <test>", saleAllocationId: null },
    ];
    const a = buildAccountStatement({ partnerName: "Sneakers SA", from: T0, to: T0, openingRappen: 5000, entries: e });
    expect(a.lines[0].label).toBe("Versement : 2026-000007");
    expect(a.closingRappen).toBe(300);
    const html = renderAccountStatementHtml(a);
    expect(html).toContain("Geste commercial &lt;test&gt;");
    const csv = accountStatementCsv(a).slice(1).trim().split("\r\n");
    expect(csv[0].split(";")).toHaveLength(7);
    expect(csv[1]).toContain("Solde d'ouverture");
    expect(csv.at(-1)).toContain("Solde de clôture");
    expect(csv.at(-1)!.endsWith("3.00")).toBe(true);
  });

  it("warns when the list was cut", () => {
    expect(renderAccountStatementHtml(buildAccountStatement({ partnerName: "x", from: T0, to: T0, openingRappen: 0, entries: [], truncated: true }))).toContain("tronquée");
  });
});

describe("html and csv helpers", () => {
  it("escapes the five characters", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(escapeHtml(null)).toBe("");
  });
  it("quotes separators, quotes and line breaks; neutralises formulas", () => {
    const csv = toCsv(["a", "b"], [["x;y", 'he said "hi"'], ["line\nbreak", "+1+1"], [{ n: "-12.50" }, null]]);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[1]).toBe('"x;y";"he said ""hi"""');
    expect(csv).toContain('"line\nbreak";\'+1+1');
    expect(lines[3]).toBe("-12.50;"); // a number stays a number
  });
});
