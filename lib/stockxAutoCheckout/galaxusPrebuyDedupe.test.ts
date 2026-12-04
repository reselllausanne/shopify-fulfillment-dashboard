import { describe, expect, it, vi } from "vitest";
import {
  galaxusPrebuyEnabled,
  galaxusPrebuyInput,
  galaxusPrebuyVerdict,
  runGalaxusPrebuyCheck,
} from "@/lib/stockxAutoCheckout/galaxusPrebuyDedupe";
import type { PrebuyStxHit } from "@/lib/stockxAutoCheckout/prebuyDedupe";

const candidate = {
  galaxusOrderId: "209000001",
  orderDate: new Date("2026-11-30T10:00:00Z"),
  productName: "Nike Dunk Low Panda (42)",
  styleId: "DD1391-100",
  sizeEU: "42",
  slug: "nike-dunk-low-retro-white-black-2021",
  gtin: "195866143468",
} as any;

const hit = (n: string, extra: Partial<PrebuyStxHit> = {}): PrebuyStxHit => ({
  account: "galaxus",
  orderNumber: n,
  purchaseDate: "2026-11-30T12:00:00Z",
  styleId: "DD1391-100",
  urlKey: candidate.slug,
  title: "Nike Dunk Low",
  sizeEU: "42",
  chainId: null,
  orderId: null,
  amount: 120,
  ...extra,
});

describe("galaxusPrebuyInput", () => {
  it("maps style id, size, slug and the order date as the search window start", () => {
    const i = galaxusPrebuyInput(candidate, 1);
    expect(i.sku).toBe("DD1391-100");
    expect(i.sizeEU).toBe("42");
    expect(i.urlKeyHint).toBe(candidate.slug);
    expect(i.shopifyCreatedAt).toBe("2026-11-30T10:00:00.000Z");
    expect(i.shopifyOrderName).toBe("galaxus:209000001:u1");
  });

  it("falls back to now when the order date is missing", () => {
    const now = new Date("2026-12-04T08:00:00Z");
    expect(galaxusPrebuyInput({ ...candidate, orderDate: null }, 0, now).shopifyCreatedAt).toBe(now.toISOString());
  });
});

describe("galaxusPrebuyVerdict", () => {
  it("clear when no unlinked buy", () => {
    expect(galaxusPrebuyVerdict([])).toEqual({ kind: "clear" });
  });

  it("blocks on any unlinked buy and lists order numbers", () => {
    const v = galaxusPrebuyVerdict([hit("01-AAA"), hit("03-BBB", { account: "shopify" })]);
    expect(v.kind).toBe("block");
    if (v.kind === "block") {
      expect(v.detail).toContain("01-AAA (galaxus EU 42 2026-11-30)");
      expect(v.detail).toContain("03-BBB (shopify");
    }
  });

  it("caps the detail at 5 orders", () => {
    const v = galaxusPrebuyVerdict(["1", "2", "3", "4", "5", "6", "7"].map((n) => hit(`01-${n}`)));
    expect(v.kind === "block" && v.detail.endsWith("+2")).toBe(true);
  });
});

describe("runGalaxusPrebuyCheck", () => {
  it("fails closed (unavailable) when the StockX list cannot be read", async () => {
    const find = vi.fn().mockRejectedValue(new Error("No StockX account tokens"));
    const v = await runGalaxusPrebuyCheck(candidate, 0, { find });
    expect(v).toEqual({ kind: "unavailable", detail: "No StockX account tokens" });
  });

  it("passes the mapped input to the matcher", async () => {
    const find = vi.fn().mockResolvedValue([hit("01-X")]);
    const v = await runGalaxusPrebuyCheck(candidate, 2, { find });
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ sku: "DD1391-100", shopifyOrderName: "galaxus:209000001:u2" }));
    expect(v.kind).toBe("block");
  });
});

describe("galaxusPrebuyEnabled", () => {
  it("on by default, off with 0/false/off", () => {
    expect(galaxusPrebuyEnabled({})).toBe(true);
    expect(galaxusPrebuyEnabled({ GALAXUS_PREBUY_DEDUPE: "0" })).toBe(false);
    expect(galaxusPrebuyEnabled({ GALAXUS_PREBUY_DEDUPE: "off" })).toBe(false);
    expect(galaxusPrebuyEnabled({ GALAXUS_PREBUY_DEDUPE: "1" })).toBe(true);
  });
});
