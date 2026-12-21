import { describe, expect, it } from "vitest";
import { fillEnabled, goatQuery, inFillHours, pickCandidates, runFillPass, stockxNotAnOption, type FillDeps } from "../elsewhereFill";
import type { TodoTask, TodoUnit, TodoVerdict } from "../todo";

const verdict = (status: string, code: string | null = null): TodoVerdict => ({ at: "2026-12-21T08:00:00Z", status, reason: null, code, detail: null, source: "checkout", cheapestChf: null, lane: null, pageTotalChf: null });
const task = (code: string, history: TodoVerdict[] = []): TodoTask => ({
  type: "to_buy",
  reason: code,
  code,
  explanation: "",
  suggestedAction: "",
  actions: [],
  severity: "normal",
  lineKey: "shopify:1",
  channel: "shopify",
  orderRef: "#1",
  sellChf: 150,
  bestBuyChf: null,
  bestLane: null,
  gapPct: null,
  stockxOrderNumber: null,
  lastVerdictAt: null,
  history,
});
let n = 0;
const unit = (o: Partial<TodoUnit> = {}): TodoUnit => {
  n += 1;
  return {
    id: `u${n}`,
    channel: "SHOPIFY",
    channelLabel: "Site",
    orderRef: `#${n}`,
    channelOrderId: null,
    lineRef: `L${n}`,
    unitIndex: 0,
    productName: `Nike Dunk Low ${n}`,
    sizeLabel: "42",
    gtin: null,
    sku: `DD1391-${100 + n}-42`,
    imageUrl: null,
    customerName: null,
    countryCode: "CH",
    express: false,
    orderedAt: `2026-12-${String(10 + (n % 10)).padStart(2, "0")}T10:00:00Z`,
    ageDays: 3,
    state: "ORDERED",
    stateLabel: "",
    supplier: { name: null, ref: null, tracking: null, eta: null, purchasedAt: null, cancelledAt: null, source: null },
    issue: { kind: "TO_BUY", text: "" },
    oversold: false,
    groupKey: `k${n}`,
    task: task("too_expensive", [verdict("too_expensive", "margin")]),
    excludedWord: null,
    stockx: null,
    elsewhere: null,
    ...o,
  };
};

describe("which pairs StockX cannot supply", () => {
  it("a cancelled StockX buy, or the buyer's last word: too expensive, no seller, not on StockX", () => {
    expect(stockxNotAnOption(unit({ issue: { kind: "SUPPLIER_CANCELLED", text: "" }, task: null }))).toBe(true);
    expect(stockxNotAnOption(unit({ task: task("retry", [verdict("retry", "margin")]) }))).toBe(true);
    expect(stockxNotAnOption(unit({ task: task("never_tried", [verdict("no_sellers")]) }))).toBe(true);
    expect(stockxNotAnOption(unit({ task: task("rebuy_not_stockx") }))).toBe(true);
    expect(stockxNotAnOption(unit({ stockx: { orderNumber: "01-AB", status: "CANCELED", word: "CANCELLED", awb: null }, task: null }))).toBe(true);
  });

  it("a pair the buyer still tries, never tried, or held is left to StockX", () => {
    expect(stockxNotAnOption(unit({ task: null }))).toBe(false);
    expect(stockxNotAnOption(unit({ task: task("needs_review", [verdict("needs_review", "prebuy_dedupe")]) }))).toBe(false);
    expect(stockxNotAnOption(unit({ task: task("never_tried") }))).toBe(false);
  });

  it("only pairs to buy or rebuy, oldest order first", () => {
    const late = unit({ issue: { kind: "LATE", text: "" } });
    const newer = unit({ orderedAt: "2026-12-20T10:00:00Z" });
    const older = unit({ orderedAt: "2026-12-01T10:00:00Z", issue: { kind: "SUPPLIER_CANCELLED", text: "" } });
    expect(pickCandidates([late, newer, older]).map((u) => u.id)).toEqual([older.id, newer.id]);
  });

  it("cancelled buys first, our own stock (not on StockX) last", () => {
    const ownStock = unit({ orderedAt: "2026-11-01T10:00:00Z", task: task("not_stockx") });
    const tooDear = unit({ orderedAt: "2026-11-15T10:00:00Z", task: task("too_expensive") });
    const cancelled = unit({ orderedAt: "2026-12-20T10:00:00Z", issue: { kind: "SUPPLIER_CANCELLED", text: "" } });
    expect(pickCandidates([ownStock, tooDear, cancelled]).map((u) => u.id)).toEqual([cancelled.id, tooDear.id, ownStock.id]);
  });
});

describe("the fill pass", () => {
  const deps = (over: Partial<FillDeps> & { list: TodoUnit[] }): FillDeps & { goatCalls: string[]; searchCalls: string[] } => {
    const goatCalls: string[] = [];
    const searchCalls: string[] = [];
    return {
      goatCalls,
      searchCalls,
      units: async () => over.list,
      goatFresh: over.goatFresh ?? (async () => new Set<string>()),
      goat:
        over.goat ??
        (async (u) => {
          goatCalls.push(u.id);
          return "checked";
        }),
      search:
        over.search ??
        (async (u) => {
          searchCalls.push(u.id);
          return { paid: true };
        }),
    };
  };

  it("asks GOAT once per pair not asked in the last 24 h, and pays at most 3 shop searches", async () => {
    const list = Array.from({ length: 6 }, () => unit());
    const twin = unit({ productName: list[0].productName, sku: list[0].sku, sizeLabel: list[0].sizeLabel });
    const d = deps({ list: [...list, twin], goatFresh: async () => new Set([`s:${list[1].sku!.replace(/-42$/, "").toLowerCase().replace(/[^a-z0-9]/g, "")}|42`]) });
    const r = await runFillPass(d, { now: new Date("2026-12-21T09:00:00Z") });
    expect(r.candidates).toBe(7);
    // six distinct pairs, one already asked today: five GOAT lookups, the twin shares its pair's.
    expect(d.goatCalls).toHaveLength(5);
    expect(d.goatCalls).not.toContain(list[1].id);
    expect(r.paid).toBe(3);
    expect(d.searchCalls).toHaveLength(3);
  });

  it("stops GOAT lookups for the pass when the first ones all fail (answers that cannot be kept)", async () => {
    const list = Array.from({ length: 10 }, () => unit());
    let calls = 0;
    const d = deps({
      list,
      goat: async () => {
        calls += 1;
        throw new Error("violates check constraint");
      },
    });
    const r = await runFillPass(d, { now: new Date("2026-12-21T09:00:00Z") });
    expect(calls).toBe(3);
    expect(r.goatFailed).toBe(3);
    expect(r.errors.some((e) => /arrêt pour ce passage/.test(e))).toBe(true);
  });

  it("a stored search costs nothing; a pair paid for is not paid again by the next pass", async () => {
    const list = Array.from({ length: 4 }, (_, i) => unit({ orderedAt: `2026-12-0${i + 1}T10:00:00Z` }));
    const memo = new Map<string, number>();
    let calls = 0;
    const d = deps({
      list,
      search: async (u) => {
        calls += 1;
        return { paid: u.id !== list[0].id };
      },
    });
    const first = await runFillPass(d, { now: new Date("2026-12-21T09:00:00Z"), paidMemo: memo });
    expect(first.paid).toBe(3);
    expect(calls).toBe(4);
    calls = 0;
    const second = await runFillPass(d, { now: new Date("2026-12-21T09:30:00Z"), paidMemo: memo });
    expect(second.paid).toBe(0);
    expect(calls).toBe(1); // only the stored one is read again
  });

  it("GOAT memory unreadable: no GOAT lookup this pass, the shops are still searched; a failing lookup never stops the pass", async () => {
    const list = Array.from({ length: 2 }, () => unit());
    const d = deps({ list, goatFresh: async () => Promise.reject(new Error("db down")) });
    const r = await runFillPass(d, { now: new Date("2026-12-21T09:00:00Z") });
    expect(d.goatCalls).toHaveLength(0);
    expect(r.errors[0]).toContain("db down");
    expect(r.paid).toBe(2);
    const e = deps({ list, goat: async () => Promise.reject(new Error("pckt 500")) });
    const r2 = await runFillPass(e, { now: new Date("2026-12-21T09:00:00Z"), goatMax: 1 });
    expect(r2.goatFailed).toBe(1);
    expect(r2.paid).toBe(2);
  });
});

describe("what GOAT is asked with", () => {
  const fromName = (name: string) => /\((\d{2}(?:\.\d)?)\)\s*$/.exec(name)?.[1] ?? null;

  it("the StockX catalogue's style id and size first (Galaxus units carry neither)", () => {
    expect(goatQuery({ sku: "STX_195734515347", sizeLabel: null, productName: "Reebok Classic Leather (47)" }, { supplierSku: "GY3599/100008790", sizeRaw: "EU 47" }, fromName)).toEqual({ styleId: "GY3599", sizeEU: "EU 47" });
  });

  it("else the unit's own sku without its size, and the size of its name", () => {
    expect(goatQuery({ sku: "IH4387-45 1/3", sizeLabel: "45 1/3", productName: "adidas Samba OG" }, null, fromName)).toEqual({ styleId: "IH4387", sizeEU: "45 1/3" });
    expect(goatQuery({ sku: "687995WIC939061/687995WIDN59061-38", sizeLabel: "38", productName: "Alexander McQueen Sprint Runner" }, null, fromName)).toEqual({ styleId: "687995WIC939061", sizeEU: "38" });
    expect(goatQuery({ sku: "STX_196565724373", sizeLabel: null, productName: "Ugg Lowmel (39)" }, null, fromName)).toBeNull();
    expect(goatQuery({ sku: "1144032-SAN", sizeLabel: null, productName: "Ugg Lowmel (39)" }, null, fromName)).toEqual({ styleId: "1144032-SAN", sizeEU: "39" });
  });
});

describe("when and whether it runs", () => {
  it("08:00–20:00 in Zurich", () => {
    expect(inFillHours(new Date("2026-12-21T07:30:00Z"))).toBe(true); // 08:30
    expect(inFillHours(new Date("2026-12-21T06:59:00Z"))).toBe(false); // 07:59
    expect(inFillHours(new Date("2026-12-21T19:00:00Z"))).toBe(false); // 20:00
  });

  it("on unless ELSEWHERE_FILL=0", () => {
    expect(fillEnabled({} as NodeJS.ProcessEnv)).toBe(true);
    expect(fillEnabled({ ELSEWHERE_FILL: "0" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(fillEnabled({ ELSEWHERE_FILL: "1" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});
