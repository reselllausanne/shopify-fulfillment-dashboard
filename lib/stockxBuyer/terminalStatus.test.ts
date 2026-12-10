import { describe, expect, it } from "vitest";
import {
  isTerminalStockxBuyStatus,
  stockxStatusNotTerminalWhere,
  stockxStatusTerminalWhere,
} from "@/lib/stockxBuyer/terminalStatus";

// Tiny evaluator of the Prisma subset used by the fragments, with SQL three-valued logic
// (null = UNKNOWN): `col IN (...)` / `col LIKE` on a NULL column is UNKNOWN, NOT(UNKNOWN) is UNKNOWN,
// and a row is returned only when the whole WHERE is TRUE.
type Tri = boolean | null;
const and = (xs: Tri[]): Tri => (xs.includes(false) ? false : xs.includes(null) ? null : true);
const or = (xs: Tri[]): Tri => (xs.includes(true) ? true : xs.includes(null) ? null : false);
const not = (x: Tri): Tri => (x === null ? null : !x);

function evalWhere(where: any, status: string | null): Tri {
  const parts: Tri[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (key === "OR") parts.push(or((value as any[]).map((w) => evalWhere(w, status))));
    else if (key === "AND") parts.push(and((value as any[]).map((w) => evalWhere(w, status))));
    else if (key === "NOT") {
      const list = Array.isArray(value) ? value : [value];
      parts.push(and(list.map((w) => not(evalWhere(w, status)))));
    } else if (key === "stockxStatus") {
      const f = value as any;
      if (f === null) parts.push(status === null);
      else if (status === null) parts.push(null);
      else if (f.in) parts.push(f.in.includes(status));
      else if (f.contains) parts.push(status.toLowerCase().includes(String(f.contains).toLowerCase()));
      else throw new Error("unsupported filter");
    } else throw new Error(`unsupported key ${key}`);
  }
  return and(parts);
}
const selected = (where: any, status: string | null) => evalWhere(where, status) === true;

const TERMINAL = ["CANCELLED", "CANCELED", "canceled_by_seller", "Order Canceled", "REFUNDED", "Refund Issued", "refund_issued"];
const LIVE = ["SHIPPED", "AC_RECEIVED", "ORDER_CREATED", "BUYER_RECEIVED", "DELIVERED", "DB_RECONCILE", ""];

describe("isTerminalStockxBuyStatus", () => {
  it("every cancel / refund spelling is terminal", () => {
    for (const s of TERMINAL) expect(isTerminalStockxBuyStatus(s), s).toBe(true);
  });
  it("in-progress statuses, blank and null are not terminal", () => {
    for (const s of LIVE) expect(isTerminalStockxBuyStatus(s), s).toBe(false);
    expect(isTerminalStockxBuyStatus(null)).toBe(false);
    expect(isTerminalStockxBuyStatus(undefined)).toBe(false);
  });
});

describe("Prisma terminal fragments follow the same rule", () => {
  it("terminal fragment selects exactly the terminal spellings (never NULL)", () => {
    for (const s of [...TERMINAL, ...LIVE]) {
      expect(selected(stockxStatusTerminalWhere(), s), s).toBe(isTerminalStockxBuyStatus(s));
    }
    expect(selected(stockxStatusTerminalWhere(), null)).toBe(false);
  });

  it("the old exact NOT IN list drops NULL rows and misses spellings (the bug)", () => {
    const old = { NOT: { stockxStatus: { in: ["CANCELLED", "REFUNDED"] } } };
    expect(selected(old, null)).toBe(false);
    expect(selected(old, "canceled_by_seller")).toBe(true);
    expect(selected(old, "REFUNDED")).toBe(false);
  });

  it("nullable columns (Galaxus / Decathlon): NULL is selected, every terminal spelling is not", () => {
    const where = stockxStatusNotTerminalWhere({ nullable: true });
    expect(selected(where, null)).toBe(true);
    for (const s of LIVE) expect(selected(where, s), s).toBe(true);
    for (const s of TERMINAL) expect(selected(where, s), s).toBe(false);
  });

  it("required column (OrderMatch): no null filter is emitted, terminal spellings still excluded", () => {
    const where = stockxStatusNotTerminalWhere({ nullable: false });
    expect(JSON.stringify(where)).not.toContain('"stockxStatus":null');
    for (const s of LIVE) expect(selected(where, s), s).toBe(true);
    for (const s of TERMINAL) expect(selected(where, s), s).toBe(false);
  });

  it("extraTerminal statuses close a row too, NULL still selected on nullable columns", () => {
    const extra = ["BUYER_RECEIVED", "MANUAL"];
    const where = stockxStatusNotTerminalWhere({ nullable: true, extraTerminal: extra });
    expect(selected(where, "BUYER_RECEIVED")).toBe(false);
    expect(selected(where, "MANUAL")).toBe(false);
    expect(selected(where, "REFUNDED")).toBe(false);
    expect(selected(where, "AC_RECEIVED")).toBe(true);
    expect(selected(where, null)).toBe(true);
  });
});
