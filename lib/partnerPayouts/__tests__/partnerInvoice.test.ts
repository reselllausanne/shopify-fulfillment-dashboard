import { describe, expect, it } from "vitest";
import { renderPartnerInvoiceHtml, type PayoutStatement } from "../statements";

const statement: PayoutStatement = {
  header: {
    id: "p1",
    partnerId: "pa",
    partnerName: "Nerny",
    statementNumber: "2026-000007",
    status: "APPROVED",
    createdAt: new Date("2026-12-16T10:00:00Z"),
    periodStart: new Date("2026-12-01T00:00:00Z"),
    periodEnd: new Date("2026-12-15T00:00:00Z"),
    amountRappen: 18000,
    accountHolder: "Nerny Sàrl",
    ibanMasked: "CH93 •••• 5678",
    bankReference: null,
    paidAt: null,
    vatRateBp: 0,
    priceBasis: "INC_VAT",
  } as PayoutStatement["header"],
  lines: [
    { key: "a", date: new Date("2026-12-03T10:00:00Z"), orderRef: "G-1", productName: "Hoka Anacapa", sizeLabel: "EU 40", labelCode: "NER-0001", saleRappen: 20000, commissionRappen: -2000, feesRappen: 0, otherRappen: 0, netRappen: 18000, note: null },
  ],
  totals: { saleRappen: 20000, commissionRappen: -2000, feesRappen: 0, otherRappen: 0, netRappen: 18000, lineCount: 1 },
  consistent: true,
};

describe("renderPartnerInvoiceHtml", () => {
  it("is the depositor's invoice to us for the payout amount, with his bank details", () => {
    const html = renderPartnerInvoiceHtml(
      statement,
      {
        issuer: { name: "Nerny", addressLines: ["Rue du Lac 1", "1000 Lausanne"], iban: "CH9300762011623852957", bic: null, accountHolder: "Nerny Sàrl", vatNumber: "CHE-123.456.789 TVA" },
        recipient: { name: "Resell Lausanne", addressLines: ["Chemin de Bas-de-Plan 6", "1030 Bussigny"] },
      },
      new Date("2026-12-16T12:00:00Z")
    );
    expect(html).toContain("Facture F-2026-000007");
    expect(html).toContain("CHF 180.00");
    expect(html).toContain("CH9300762011623852957");
    expect(html).toContain("CHE-123.456.789 TVA");
    expect(html).toContain("Resell Lausanne");
    expect(html).toContain("Hoka Anacapa");
    expect(html).toContain("À régler par virement bancaire");
    expect(html).not.toContain("<script");
  });

  it("escapes what the depositor typed", () => {
    const html = renderPartnerInvoiceHtml(statement, { issuer: { name: "<b>x</b>", addressLines: [], iban: null, bic: null, accountHolder: null, vatNumber: null }, recipient: { name: "R", addressLines: [] } });
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});
