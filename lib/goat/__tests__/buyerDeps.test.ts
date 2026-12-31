import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { reduceEvents, type LedgerEvent } from "@/lib/stockxBuyer/ledger";
import type { JobState } from "@/lib/stockxBuyer/policy";
import { stockxSays, unitKey } from "../buyerDeps";
import { listClaims, writeClaim } from "../claims";
import { freeCancelled } from "../follow";

const T = 1_800_000_000_000;
const attempt = (key: string, t: number): LedgerEvent => ({ t, ev: "attempt", key, source: key.startsWith("galaxus") ? "galaxus" : "shopify", orderRef: "1", title: "t" });
const state = (key: string, status: JobState["status"], reason = "x"): LedgerEvent => ({ t: T, ev: "state", state: { key, status, reason, at: T, tries: 1, source: "shopify", orderRef: "1" } as JobState });
const says = (key: string, ...e: LedgerEvent[]) => stockxSays(reduceEvents(e), key, T + 60_000);

describe("the StockX buyer has the pair", () => {
  it("while it tries, once bought, when a person holds it, when a buy is possible", () => {
    expect(says("shopify:1", attempt("shopify:1", T))).toMatch(/dessus/);
    expect(says("shopify:1", attempt("shopify:1:rebuy:a:b", T))).toMatch(/dessus/);
    expect(says("galaxus:l:0", attempt("galaxus:l:0", T))).toMatch(/dessus/);
    expect(says("shopify:1", state("shopify:1", "bought"))).toMatch(/achetée/);
    expect(says("shopify:1", state("shopify:1", "held"))).toMatch(/personne/);
    expect(says("shopify:1", state("shopify:1", "needs_review", "paid_no_number"))).toMatch(/possible/);
  });
  it("not when it found StockX too dear, when it is another pair, or when a Galaxus attempt is old", () => {
    expect(says("shopify:1", state("shopify:1", "too_expensive", "goat_cheaper"))).toBeNull();
    expect(says("galaxus:l:0", attempt("galaxus:l:1", T))).toBeNull();
    expect(says("galaxus:l:0", attempt("galaxus:l:0", T - 3_600_000))).toBeNull();
    expect(says("shopify:1", attempt("shopify:1", T - 3_600_000))).toMatch(/dessus/);
  });
  it("a purchase StockX cancelled does not block; a newer one does", () => {
    const bought = (n: string): LedgerEvent => ({ t: T, ev: "state", state: { key: "shopify:1", status: "bought", at: T, tries: 1, source: "shopify", orderRef: "1", stockxOrderNumber: n } as JobState });
    expect(stockxSays(reduceEvents([bought("03-AAA")]), "shopify:1", T, "03-AAA")).toBeNull();
    expect(stockxSays(reduceEvents([bought("03-BBB")]), "shopify:1", T, "03-AAA")).toMatch(/achetée/);
  });
  it("same key as the StockX buyer, per channel", () => {
    const u = { lineRef: "gid://shopify/LineItem/77", unitIndex: 0, orderRef: "#1" };
    expect(unitKey({ ...u, channel: "SHOPIFY" })).toBe("shopify:77");
    expect(unitKey({ ...u, channel: "GALAXUS_WAREHOUSE", lineRef: "abc-1", unitIndex: 2 })).toBe("galaxus:abc-1:2");
    expect(unitKey({ ...u, channel: "DECATHLON" })).toBeNull();
  });
});

describe("GOAT cancels a purchase of the buyer", () => {
  it("frees the pair for StockX, and only that one", async () => {
    process.env.GOAT_BUYER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "goat-buyer-"));
    const c = { unitId: "u", orderRef: "1", title: "t", at: T, status: "paid" as const };
    writeClaim({ ...c, key: "shopify:1", goatOrder: "100" });
    writeClaim({ ...c, key: "shopify:2", goatOrder: "200" });
    const release = vi.fn(async () => {});
    const o = (number: string, statusKey: string) => ({ number, orderNumber: `GOAT-${number}`, statusKey, statusTitle: null });
    expect(await freeCancelled([o("100", "canceled"), o("200", "shipped_goat")], release)).toEqual(["shopify:1"]);
    expect(release).toHaveBeenCalledWith("shopify:1");
    expect(listClaims().map((x) => x.key)).toEqual(["shopify:2"]);
  });
});
