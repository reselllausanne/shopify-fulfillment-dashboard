import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  barcodesGgBudgetLeft,
  fillMissingGtinsForProduct,
  isGoodGtin,
  planGtinFill,
  resetBarcodesGgBudgetForTests,
  rowsNeedingLookup,
  type GtinFillIo,
  type GtinFillRow,
} from "@/galaxus/gtin/fillMissingGtins";
import { normalizeEuSize, parseBarcodesGgSizerun } from "@/lib/barcodesGg";

const G40 = "4068812204180";
const G41 = "4068812204159";
const G38_23 = "4068812204203";

function row(over: Partial<GtinFillRow>): GtinFillRow {
  return {
    kvId: "kv-" + (over.sizeEu ?? "x"),
    sizeEu: "41 1/3",
    kvGtin: null,
    kvEan: null,
    svId: "stx_" + (over.sizeEu ?? "x"),
    svGtin: null,
    svStock: 1,
    mappingStatus: "PENDING_GTIN",
    mappingUpdatedAt: null,
    ...over,
  };
}

describe("isGoodGtin", () => {
  it("accepts real barcodes and refuses a wrong check digit or a bad length", () => {
    expect(isGoodGtin(G40)).toBe(true);
    expect(isGoodGtin(G41)).toBe(true);
    expect(isGoodGtin("4068812204158")).toBe(false);
    expect(isGoodGtin("123")).toBe(false);
    expect(isGoodGtin(null)).toBe(false);
  });
});

describe("planGtinFill, what we already hold", () => {
  it("copies the barcode of the offer to the catalogue size, and back, without overwriting", () => {
    const rows = [
      row({ sizeEu: "41 1/3", svGtin: G41 }),
      row({ sizeEu: "40", kvGtin: G40 }),
      row({ sizeEu: "42", svGtin: G40, kvGtin: G41 }),
    ];
    const actions = planGtinFill(rows, null);
    expect(actions).toEqual([
      { kind: "kv", kvId: "kv-41 1/3", gtin: G41 },
      { kind: "sv", svId: "stx_40", kvId: "kv-40", gtin: G40, source: "local" },
    ]);
  });
});

describe("planGtinFill, the size run of the style", () => {
  const style = [
    { eu: "38 2/3", gtin: G38_23, verified: true },
    { eu: "41 1/3", gtin: G41, verified: true },
    { eu: "40", gtin: G40, verified: false },
  ];
  it("fills in-stock sizes without any barcode from verified barcodes of the same EU size", () => {
    const actions = planGtinFill([row({ sizeEu: "38 2/3" }), row({ sizeEu: "40" })], style);
    expect(actions).toEqual([
      { kind: "sv", svId: "stx_38 2/3", kvId: "kv-38 2/3", gtin: G38_23, source: "barcodes.gg" },
      { kind: "kv", kvId: "kv-38 2/3", gtin: G38_23 },
    ]);
  });
  it("never reuses a barcode another size of the product already holds", () => {
    const rows = [row({ sizeEu: "38 2/3" }), row({ sizeEu: "41 1/3", svGtin: G38_23 })];
    expect(planGtinFill(rows, style).filter((a) => a.kind === "sv")).toEqual([]);
  });
  it("leaves out-of-stock sizes and sizes looked up in vain less than 60 days ago", () => {
    const now = Date.now();
    const rows = [
      row({ sizeEu: "38 2/3", svStock: 0 }),
      row({ sizeEu: "41 1/3", mappingStatus: "NOT_FOUND", mappingUpdatedAt: new Date(now - 3 * 86400_000) }),
    ];
    expect(rowsNeedingLookup(rows, now)).toEqual([]);
    const old = row({ sizeEu: "41 1/3", mappingStatus: "NOT_FOUND", mappingUpdatedAt: new Date(now - 70 * 86400_000) });
    expect(rowsNeedingLookup([old], now)).toHaveLength(1);
  });
});

describe("barcodes.gg answers", () => {
  it("reads the size run and normalises size labels", () => {
    const res = parseBarcodesGgSizerun({
      error: false,
      barcodes: [
        { product_barcode_value: G41, product_size: { eu: "41 1/3" }, isVerified: true },
        { product_barcode_value: G40, product_size: { eu: "40" }, isVerified: false },
      ],
    });
    expect(res).toEqual({ ok: true, sizes: [{ eu: "41 1/3", gtin: G41, verified: true }, { eu: "40", gtin: G40, verified: false }] });
    expect(parseBarcodesGgSizerun({ error: true })).toEqual({ ok: false, reason: "not_found" });
    expect(normalizeEuSize(" EU 41⅓ ")).toBe("41 1/3");
  });
});

describe("fillMissingGtinsForProduct", () => {
  beforeAll(() => {
    process.env.GTIN_FILL_MIN_INTERVAL_MS = "0";
  });
  beforeEach(() => resetBarcodesGgBudgetForTests());
  function io(rows: GtinFillRow[]): GtinFillIo & { applied: unknown[]; notFound: string[][] } {
    const applied: unknown[] = [];
    const notFound: string[][] = [];
    return {
      applied,
      notFound,
      loadRows: async () => rows,
      apply: async (actions) => {
        applied.push(...actions);
        return { kv: actions.filter((a) => a.kind === "kv").length, sv: actions.filter((a) => a.kind === "sv").length };
      },
      markNotFound: async (ids) => {
        notFound.push(ids);
      },
    };
  }

  it("does the local copy without any call when every size already has a barcode somewhere", async () => {
    const lookup = vi.fn();
    const out = await fillMissingGtinsForProduct("p1", "HQ4746", { io: io([row({ svGtin: G41 })]), lookup });
    expect(lookup).not.toHaveBeenCalled();
    expect(out.kvFilled).toBe(1);
  });

  it("asks Barcodes.gg once for the style, fills what it knows and marks the rest not found", async () => {
    const lookup = vi.fn(async () => ({ ok: true as const, sizes: [{ eu: "41 1/3", gtin: G41, verified: true }] }));
    const fake = io([row({ sizeEu: "41 1/3" }), row({ sizeEu: "42" })]);
    const out = await fillMissingGtinsForProduct("p1", "HQ4746", { io: fake, lookup, dailyMax: 10 });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(out.fromBarcodesGg).toBe(1);
    expect(fake.notFound).toEqual([["stx_42"]]);
  });

  it("marks sizes not found when the style is unknown, and stops at the daily ceiling", async () => {
    const lookup = vi.fn(async () => ({ ok: false as const, reason: "not_found" as const }));
    const fake = io([row({ sizeEu: "41 1/3" })]);
    await fillMissingGtinsForProduct("p1", "ZZ0000", { io: fake, lookup, dailyMax: 1 });
    expect(fake.notFound).toEqual([["stx_41 1/3"]]);
    expect(barcodesGgBudgetLeft(1)).toBe(0);
    await fillMissingGtinsForProduct("p2", "ZZ0001", { io: io([row({ sizeEu: "41 1/3" })]), lookup, dailyMax: 1 });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("pauses all calls after a quota refusal", async () => {
    const lookup = vi.fn(async () => ({ ok: false as const, reason: "quota" as const }));
    await fillMissingGtinsForProduct("p1", "HQ4746", { io: io([row({})]), lookup, dailyMax: 50 });
    expect(barcodesGgBudgetLeft(50)).toBe(0);
  });
});
