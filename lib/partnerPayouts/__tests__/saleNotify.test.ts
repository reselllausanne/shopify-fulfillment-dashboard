import { describe, expect, it, vi } from "vitest";
import type { AllocationRow } from "../facts";
import { notifyPayoutPaid, notifySettledSales, payoutLine, saleLine } from "../saleNotify";

const row = (over: Partial<AllocationRow> = {}): AllocationRow => ({
  id: "al1",
  unitId: "u1",
  channel: "GALAXUS",
  orderRef: "G-1",
  status: "SHIPPED",
  terms: { ownerKind: "PARTNER", ownerPartnerId: "pA", priceAtAllocation: { currency: "CHF", publicPrice: "149.90", sellerNet: null } },
  shippedAt: "2026-12-01T10:00:00Z",
  ownerKind: "PARTNER",
  ownerPartnerId: "pA",
  labelCode: "WH-1",
  itemName: "Dunk Low",
  itemBrand: "Nike",
  sizeLabel: "42",
  ...over,
});

/** A fake accounts database: one ACTIVE user per partner who wants both kinds of email. */
const accountsDb = (users: { partnerId: string; email: string }[]) =>
  ({
    partnerUser: {
      findMany: async ({ where }: any) => users.filter((u) => u.partnerId === where.partnerId).map((u) => ({ id: u.email, email: u.email, name: null })),
    },
  }) as any;

/** A fake payouts connection answering the two reads of the module. */
const conn = (rows: AllocationRow[], names: Record<string, string>) =>
  ({
    $queryRaw: async (q: any) => {
      const text = String(q.sql ?? q.text ?? "");
      if (/FROM "Partner"/.test(text)) return [{ name: names[String(q.values[0])] }];
      return rows.filter((r) => q.values.includes(r.id));
    },
  }) as any;

describe("saleLine / payoutLine", () => {
  it("names the pair, the size, the price frozen at reservation and the channel", () => {
    expect(saleLine(row())).toBe("Nike Dunk Low, pointure 42 — CHF 149.90 (Galaxus, commande G-1)");
  });
  it("leaves the price out when the reservation had none", () => {
    expect(saleLine(row({ terms: { ownerKind: "PARTNER", ownerPartnerId: "pA" } }))).toBe("Nike Dunk Low, pointure 42 (Galaxus, commande G-1)");
  });
  it("formats a payout with its statement number", () => {
    expect(payoutLine(125000, "2026-000012")).toBe("CHF 1’250.00, relevé n° 2026-000012");
  });
});

describe("notifySettledSales", () => {
  it("sends one mail per partner with one line per pair, to that partner's users only", async () => {
    process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
    const mailer = { sendRawEmail: vi.fn(async (i: any) => ({ ok: true as const, provider: "t", to: i.to })) };
    const rows = [row(), row({ id: "al2", orderRef: "G-2", sizeLabel: "43" }), row({ id: "al3", terms: { ownerKind: "PARTNER", ownerPartnerId: "pB", priceAtAllocation: { currency: "CHF", publicPrice: "80" } }, ownerPartnerId: "pB", itemName: "Gel-Kayano", itemBrand: "ASICS" })];
    const res = await notifySettledSales(
      conn(rows, { pA: "Sneakers A", pB: "Boutique B" }),
      [
        { partnerId: "pA", allocationId: "al1" },
        { partnerId: "pA", allocationId: "al2" },
        { partnerId: "pB", allocationId: "al3" },
      ],
      { accountsDb: accountsDb([{ partnerId: "pA", email: "a@a.ch" }, { partnerId: "pB", email: "b@b.ch" }]), mailer }
    );
    expect(res).toEqual({ partners: 2, sent: 2 });
    const [toA, toB] = mailer.sendRawEmail.mock.calls.map((c) => c[0]);
    expect(toA.to).toBe("a@a.ch");
    expect(toA.textBody).toContain("pointure 42");
    expect(toA.textBody).toContain("pointure 43");
    expect(toA.textBody).not.toContain("Gel-Kayano");
    expect(toA.ignoreOverride).toBe(true);
    expect(toB.to).toBe("b@b.ch");
    expect(toB.textBody).toContain("ASICS Gel-Kayano");
  });

  it("never throws: a mailer that fails is logged and the ledger pass goes on", async () => {
    const mailer = { sendRawEmail: vi.fn(async () => { throw new Error("smtp down"); }) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const res = await notifySettledSales(conn([row()], { pA: "A" }), [{ partnerId: "pA", allocationId: "al1" }], { accountsDb: accountsDb([{ partnerId: "pA", email: "a@a.ch" }]), mailer });
    expect(res).toEqual({ partners: 1, sent: 0 });
    const broken = { $queryRaw: async () => { throw new Error("db down"); } } as any;
    await expect(notifySettledSales(broken, [{ partnerId: "pA", allocationId: "al1" }], { accountsDb: accountsDb([]), mailer })).resolves.toEqual({ partners: 0, sent: 0 });
    warn.mockRestore();
  });

  it("does nothing when nothing was settled", async () => {
    const mailer = { sendRawEmail: vi.fn() };
    await expect(notifySettledSales(conn([], {}), [], { accountsDb: accountsDb([]), mailer })).resolves.toEqual({ partners: 0, sent: 0 });
    expect(mailer.sendRawEmail).not.toHaveBeenCalled();
  });
});

describe("notifyPayoutPaid", () => {
  it("tells the partner's users the amount and the statement number, with the balance page link", async () => {
    process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
    const mailer = { sendRawEmail: vi.fn(async (i: any) => ({ ok: true as const, provider: "t", to: i.to })) };
    const res = await notifyPayoutPaid(conn([], { pA: "Sneakers A" }), { partnerId: "pA", statementNumber: "2026-000012", amountRappen: 125000 }, { accountsDb: accountsDb([{ partnerId: "pA", email: "a@a.ch" }]), mailer });
    expect(res).toEqual({ sent: 1 });
    const mail = mailer.sendRawEmail.mock.calls[0][0];
    expect(mail.subject).toBe("Un versement a été effectué");
    expect(mail.textBody).toContain("CHF 1’250.00, relevé n° 2026-000012");
    expect(mail.textBody).toContain("https://portal.example.ch/partners/solde");
  });
});
