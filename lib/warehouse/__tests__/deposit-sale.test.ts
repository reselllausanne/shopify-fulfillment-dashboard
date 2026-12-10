import { beforeEach, describe, expect, it, vi } from "vitest";
import { depositSaleBlockers, depositSaleFactsFromRow, type DepositSaleFacts } from "../depositSale";
import type { SaleCandidate } from "../sales";
import { buildShippingRows, isFreeToSell, notFreeToSellReason, withDepositSaleFacts, type ShippingLineInput, type UnitSupply } from "../shipping";

// setUnitSaleState runs inside runOperation (a transaction with an idempotency table): replace it by a pass-through
// over a fake transaction that answers the few queries the refusal paths make.
const fake = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]>, queries: [] as string[] }));
vi.mock("../operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../operations")>()),
  runOperation: async (_db: unknown, _meta: unknown, body: (tx: unknown) => Promise<unknown>) => body(fakeTx),
}));
const fakeTx = {
  $queryRaw: async (q: { sql: string }) => {
    const text = q.sql;
    fake.queries.push(text);
    if (text.includes('FROM "WarehouseUnit" WHERE "id"')) return fake.rows.unit;
    if (text.includes('FROM "WarehouseItem" WHERE "id"')) return fake.rows.item;
    if (text.includes('FROM "WarehouseDepositAgreement"')) return fake.rows.agreement;
    if (text.includes('FROM "WarehouseUnitPrice"')) return fake.rows.price;
    throw new Error(`unexpected query: ${text.slice(0, 80)}`);
  },
};

import { setUnitSaleState } from "../units";

const OK: DepositSaleFacts = { agreementActive: true, hasPrice: true };

describe("depositSaleBlockers: a depositor pair needs an active agreement and a price entered", () => {
  it("is empty only when both hold", () => {
    expect(depositSaleBlockers(OK)).toEqual([]);
  });
  it("names each missing condition", () => {
    expect(depositSaleBlockers({ ...OK, agreementActive: false })).toEqual(["pas d'accord de dépôt actif"]);
    expect(depositSaleBlockers({ ...OK, hasPrice: false })).toEqual(["pas de prix saisi"]);
  });
  it("fails closed when the facts are unknown", () => {
    expect(depositSaleBlockers(null)).toHaveLength(2);
    expect(depositSaleBlockers(undefined)).toHaveLength(2);
    expect(depositSaleFactsFromRow({ agreementActive: true })).toEqual({ agreementActive: true, hasPrice: false });
    expect(depositSaleFactsFromRow({ agreementActive: "t", hasPrice: 1 })).toEqual({ agreementActive: false, hasPrice: false });
  });
});

const pair = (over: Partial<SaleCandidate & { depositSale: DepositSaleFacts | null }> = {}) =>
  ({
    unitId: "P1",
    shortRef: "P1",
    labelCode: "P1",
    gtin: "195866123456",
    ownerKind: "PARTNER",
    ownerName: "Dépôt",
    saleState: "SALE_AUTHORIZED",
    locationCode: "CH01-A",
    locationShortCode: "A",
    blockers: [],
    warnings: [],
    depositSale: OK,
    ...over,
  }) as SaleCandidate & { depositSale?: DepositSaleFacts | null };

describe("shipping: a depositor pair is free to sell only with an active agreement and a price", () => {
  it("accepts a sale-authorized depositor pair with an active agreement and a price", () => {
    expect(isFreeToSell(pair())).toBe(true);
    expect(notFreeToSellReason(pair())).toBeNull();
  });

  it.each([
    ["no active agreement", { ...OK, agreementActive: false }, "pas d'accord de dépôt actif"],
    ["no price entered", { ...OK, hasPrice: false }, "pas de prix saisi"],
  ])("refuses a depositor pair with %s", (_label, depositSale, expected) => {
    expect(isFreeToSell(pair({ depositSale }))).toBe(false);
    expect(notFreeToSellReason(pair({ depositSale }))).toContain(expected);
  });

  it("refuses a depositor pair whose facts are missing (never sold by default)", () => {
    expect(isFreeToSell(pair({ depositSale: undefined }))).toBe(false);
    expect(isFreeToSell(pair({ depositSale: null }))).toBe(false);
  });

  it("still refuses a stored-only depositor pair (existing rule, unchanged)", () => {
    expect(notFreeToSellReason(pair({ saleState: "STORAGE_ONLY" }))).toBe("paire d'un déposant en « stockage seul »");
  });

  it("leaves own pairs unchanged: no agreement or price needed", () => {
    expect(isFreeToSell(pair({ ownerKind: "OWN", ownerName: null, saleState: "STORAGE_ONLY", depositSale: null }))).toBe(true);
    expect(isFreeToSell(pair({ ownerKind: "OWN", depositSale: undefined }))).toBe(true);
  });

  it("keeps a blocker first", () => {
    expect(notFreeToSellReason(pair({ blockers: ["vente bloquée"] }))).toBe("vente bloquée");
  });

  const supply = (): UnitSupply => ({ stage: "NOT_BOUGHT", tracking: null, supplierRef: null, eta: null });
  const line = (): ShippingLineInput => ({
    channel: "A", channelLabel: "Canal A", orderRef: "#1", orderKey: "1", lineRef: "L1", productName: "Modèle", sizeLabel: "EU 42",
    gtin: "0195866123456", sku: null, imageUrl: null, customerName: null, countryCode: "CH", express: false,
    orderDate: "2026-12-05T10:00:00Z", labelScreen: "/scan", units: [supply()],
  });
  const NOW = Date.parse("2026-12-08T10:00:00Z");

  it("the shipping list does not give such a pair to an order, and says an agreement is needed", () => {
    for (const depositSale of [{ ...OK, agreementActive: false }, { ...OK, hasPrice: false }, undefined]) {
      const [row] = buildShippingRows([line()], [pair({ depositSale })], [], NOW);
      expect([row.step, row.pair]).toEqual(["TO_BUY", null]);
      expect(row.note).toContain("accord");
    }
    const [ok] = buildShippingRows([line()], [pair()], [], NOW);
    expect([ok.step, ok.pair?.unitId]).toEqual(["PICK", "P1"]);
  });
});

describe("withDepositSaleFacts: reads the facts of depositor pairs only", () => {
  const conn = (rows: unknown[], seen: string[] = []) => ({ $queryRaw: async (q: { sql: string }) => (seen.push(q.sql), rows) }) as never;

  it("does not read anything for own pairs", async () => {
    const seen: string[] = [];
    const own = pair({ ownerKind: "OWN", depositSale: undefined });
    expect(await withDepositSaleFacts(conn([], seen), [own])).toEqual([own]);
    expect(seen).toEqual([]);
  });

  it("attaches the facts, and none (so: refused) when a depositor pair is not found", async () => {
    const seen: string[] = [];
    const a = pair({ unitId: "A", depositSale: undefined });
    const b = pair({ unitId: "B", depositSale: undefined });
    const out = await withDepositSaleFacts(conn([{ unitId: "A", agreementActive: true, hasPrice: true }], seen), [a, b]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(`"status" = 'ACTIVE'`);
    expect(seen[0]).toContain(`"publicPrice" > 0`);
    expect(out.map((c) => [c.unitId, isFreeToSell(c)])).toEqual([["A", true], ["B", false]]);
  });
});

describe("setUnitSaleState: authorizing a depositor pair needs an active agreement and a price entered", () => {
  const UNIT = "5b1f3f0e-1c2d-4e3f-8a4b-5c6d7e8f9a0b";
  const unit = (over: Record<string, unknown> = {}) => ({
    id: UNIT, itemId: "item", ownerKind: "PARTNER", ownerPartnerId: "partner", qcState: "PASSED", presence: "PRESENT", saleState: "STORAGE_ONLY", version: 1, ...over,
  });
  const authorize = () => setUnitSaleState({} as never, { opKey: "op-0000-sale", unitId: UNIT, saleState: "SALE_AUTHORIZED" }, { role: "admin", operatorId: null, stationId: null });
  const refusal = async () => {
    try {
      await authorize();
    } catch (err: any) {
      return err as { code: string; details: { blockers: string[] } };
    }
    throw new Error("expected a refusal");
  };

  beforeEach(() => {
    fake.rows = { unit: [unit()], item: [{ status: "ACTIVE" }], agreement: [{ id: "ag" }], price: [{ id: "pr" }] };
    fake.queries = [];
  });

  it("refuses a pair with no price entered", async () => {
    fake.rows.price = [];
    const err = await refusal();
    expect(err.code).toBe("UNIT_STATE_CONFLICT");
    expect(err.details.blockers).toEqual(["pas de prix saisi"]);
    // the price in force, > 0, of this very variant
    const q = fake.queries.find((t) => t.includes('FROM "WarehouseUnitPrice"')) ?? "";
    expect(q).toContain(`"publicPrice" > 0`);
    expect(q).toContain(`"itemId"`);
  });

  it("refuses a partner without an active agreement", async () => {
    fake.rows.agreement = [];
    expect((await refusal()).details.blockers).toEqual(["pas d'accord de dépôt actif autorisant la vente"]);
  });

  it("lists both missing conditions at once", async () => {
    fake.rows.agreement = [];
    fake.rows.price = [];
    expect((await refusal()).details.blockers).toEqual(["pas d'accord de dépôt actif autorisant la vente", "pas de prix saisi"]);
  });

  it("does not look at agreement or price for an own pair (own pairs unchanged)", async () => {
    fake.rows.unit = [unit({ ownerKind: "OWN", ownerPartnerId: null, qcState: "PENDING" })];
    const err = await refusal();
    expect(err.details.blockers).toEqual(["contrôle non validé"]);
    expect(fake.queries.some((t) => t.includes('FROM "WarehouseUnitPrice"') || t.includes('FROM "WarehouseDepositAgreement"'))).toBe(false);
  });
});
