/**
 * Night buyer, surplus pair: a buy is paid and its link is refused because the unit already holds a LIVE other buy.
 * First surplus of a pass: the line is skipped, the pair is written down, the buyer goes on.
 * Second surplus in the same pass: HALT (systemic). Any other link refusal still halts at once.
 * Real processPair + real link function on the in-memory database; only the browser checkout is replaced.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mem } from "./memoryPrisma";

const env = vi.hoisted(() => {
  const dir = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "night-surplus-"));
  process.env.NIGHT_BUYER_DATA_DIR = dir;
  process.env.GALAXUS_PREBUY_DEDUPE = "0";
  return { dir };
});

vi.mock("@/app/lib/prisma", async () => ({ prisma: (await import("./memoryPrisma")).mem.prisma }));

const edge = vi.hoisted(() => ({
  nextBuy: 0,
  ntfy: [] as Array<{ title: string; message: string; priority?: string }>,
  /** Lines whose fresh buy must be refused as already claimed elsewhere (a NON-surplus link refusal). */
  claimedElsewhere: new Set<string>(),
}));

vi.mock("@/lib/stockxCheckout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxCheckout")>();
  const link = await import("@/lib/stockxAutoCheckout/linkAfterBuyGalaxus");
  return {
    ...actual,
    launchStockxContext: vi.fn(async () => ({ ctx: { close: async () => undefined }, page: {} })),
    runStockxAutoCheckoutForGalaxusLine: vi.fn(async (o: any) => {
      const c = o.candidate;
      edge.nextBuy += 1;
      const stockxOrderNumber = `03-FRESH${String(edge.nextBuy).padStart(5, "0")}`;
      const linked = await link.linkStockxBuyToGalaxus({
        galaxusOrderDbId: c.galaxusOrderDbId,
        galaxusOrderId: c.galaxusOrderId,
        lineId: c.lineId,
        unitIndex: o.unitIndex ?? 0,
        productName: c.productName,
        gtin: c.gtin,
        sizeEU: c.sizeEU,
        styleId: c.styleId,
        sellChf: c.sellChf,
        stockxOrderNumber,
        supplierCost: 100,
        desiredLane: "STANDARD",
        stockxCheckoutType: "STANDARD",
      } as any);
      if (!linked.ok) return link.galaxusLinkFailResult(linked, { stockxOrderNumber, totalChf: 100, lane: "STANDARD" });
      return { kind: "easy_buy", stockxOrderNumber, totalChf: 100, lane: "STANDARD", link: { matchId: linked.matchId, unitLinkStatus: linked.unitLinkStatus }, detail: null };
    }),
  };
});
vi.mock("@/lib/stockxPlaywrightProxy", () => ({ nextStockxPlaywrightProxy: vi.fn(() => null), stockxBrowserProxyMode: vi.fn(() => "off") }));
vi.mock("@/lib/stockxAutoCheckout/galaxusBuyCandidates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxAutoCheckout/galaxusBuyCandidates")>();
  return {
    ...actual,
    resolveGalaxusStxBuyCandidate: vi.fn(async ({ order, line }: any) => ({
      ok: true,
      candidate: {
        galaxusOrderId: order.galaxusOrderId,
        galaxusOrderDbId: order.id,
        orderDate: order.orderDate,
        lineId: line.id,
        lineNumber: line.lineNumber,
        gtin: line.gtin,
        providerKey: line.providerKey,
        productName: line.productName,
        sizeEU: "42",
        sellChf: 140,
        slug: "nike-dunk-low",
        styleId: "DD1391-100",
        expressBuyChf: 120,
        standardBuyChf: 110,
        desiredLaneHint: "STANDARD",
        supplierVariantId: "stx_var-1",
      },
    })),
  };
});
vi.mock("@/lib/stockxBuyer/lineOverride", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxBuyer/lineOverride")>();
  return { ...actual, readLineOverrides: vi.fn(async () => []) };
});
vi.mock("@/lib/stockxBuyer/ownedStock", () => ({
  loadOwnedStockIndex: vi.fn(async () => null),
  ownedStockBlocks: vi.fn(() => false),
  normStockGtin: (g: unknown) => String(g ?? "").replace(/\D/g, ""),
}));
vi.mock("@/lib/notify/ntfy", () => ({
  notifyNtfy: vi.fn(async (m: any) => {
    edge.ntfy.push(m);
  }),
}));
vi.mock("@/lib/stockxAuthAlert", () => ({ postSlack: vi.fn(async () => true) }));
vi.mock("@/lib/stockxBuyer/stuckAlert", () => ({ noteStuckLine: vi.fn(async () => undefined) }));
vi.mock("@/lib/stockxBuyer/cardAlert", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stockxBuyer/cardAlert")>();
  return { ...actual, raiseCardDeclined: vi.fn(async () => undefined) };
});
vi.mock("@/galaxus/orders/galaxusProcurementReconcile", () => ({ reconcileGalaxusOrderProcurement: vi.fn(async () => undefined) }));
vi.mock("@/lib/stockxDelayRebuy/sendCustomer", () => ({ sendCustomerDelayMail: vi.fn(async () => ({ sent: false })) }));

import { HALT_FILE, pairKey, processPair, type NightPair, type PairState, type SurplusPass } from "@/lib/stockxAutoCheckout/galaxusNightBuyer";
import { linkStockxBuyToGalaxus } from "@/lib/stockxAutoCheckout/linkAfterBuyGalaxus";

const GX = { dbId: "gx-db-1", ref: "GX-1001", gtin: "196975009999", variant: "stx_var-1" };
const A = "03-LIVEAAAAAA";
const B = "03-LIVEBBBBBB";

async function seed() {
  await mem.prisma.galaxusOrder.create({
    data: { id: GX.dbId, galaxusOrderId: GX.ref, orderDate: new Date(Date.now() - 3 * 86_400_000), deliveryType: "direct_delivery", cancelledAt: null, archivedAt: null, currencyCode: "CHF" },
  });
  for (const n of [1, 2, 3]) {
    await mem.prisma.galaxusOrderLine.create({
      data: {
        id: `gx-line-${n}`, orderId: GX.dbId, lineNumber: n, productName: "Nike Dunk Low (42)", gtin: GX.gtin, providerKey: "STX_196975009999",
        supplierPid: "STX_196975009999", supplierSku: "DD1391-100", size: "42", quantity: 1, unitNetPrice: 140, lineNetAmount: 140, vatRate: 8.1,
        warehouseMarkedShippedAt: null, closedAt: null,
      },
    });
  }
  await mem.prisma.variantMapping.create({
    data: { gtin: GX.gtin, supplierVariantId: GX.variant, status: "MATCHED", supplierVariant: { stock: 5 }, kickdbVariant: { sizeUs: "US M 8", product: { urlKey: "nike-dunk-low", styleId: "DD1391-100" } } },
  });
  await mem.prisma.supplierVariant.create({
    data: { supplierVariantId: GX.variant, gtin: GX.gtin, providerKey: "STX_196975009999", supplierSku: "DD1391-100", sizeRaw: "42", expressBuyPrice: 120, standardBuyPrice: 110, price: 110, lastSyncAt: new Date() },
  });
}
const link = (lineId: string, num: string) =>
  linkStockxBuyToGalaxus({
    galaxusOrderDbId: GX.dbId, galaxusOrderId: GX.ref, lineId, unitIndex: 0, productName: "Nike Dunk Low (42)", gtin: GX.gtin, sizeEU: "42",
    styleId: "DD1391-100", sellChf: 140, stockxOrderNumber: num, supplierCost: 100, desiredLane: "STANDARD",
  } as any);
const pair = (n: number): NightPair => ({
  galaxusOrderId: GX.ref, lineId: `gx-line-${n}`, lineNumber: n, gtin: GX.gtin, productName: "Nike Dunk Low (42)", orderDate: new Date(), unitIndex: 0, qty: 1,
  deliveryType: "direct_delivery",
});
const halted = () => fs.existsSync(HALT_FILE);
const run = (n: number, state: Record<string, PairState>, surplusPass?: SurplusPass) =>
  processPair(pair(n), state, { isOn: async () => true, surplusPass });

beforeEach(async () => {
  mem.reset();
  edge.nextBuy = 0;
  edge.ntfy.length = 0;
  fs.rmSync(HALT_FILE, { force: true });
  await seed();
  // Lines 1 and 2 already hold a LIVE buy (the race: the buyer still paid for a second pair).
  expect((await link("gx-line-1", A)).ok).toBe(true);
  expect((await link("gx-line-2", B)).ok).toBe(true);
});
afterAll(() => fs.rmSync(env.dir, { recursive: true, force: true }));

describe("night buyer: surplus pair", () => {
  it("first surplus of a pass: line skipped, pair written down, no halt; the buyer carries on with the next line", async () => {
    const state: Record<string, PairState> = {};
    const pass: SurplusPass = { count: 0 };
    await run(1, state, pass);
    const s = state[pairKey(pair(1))]!;
    expect(s.reason).toMatch(/^surplus 03-FRESH/);
    expect(s.stockxOrderNumber).toMatch(/^03-FRESH/);
    expect(s.status).not.toBe("bought");
    expect(halted()).toBe(false);
    expect(pass.count).toBe(1);
    expect(edge.ntfy.some((n) => /surplus/i.test(n.title))).toBe(true);
    // The line keeps ITS buy, nothing was relinked.
    expect(mem.tables.galaxusStockxMatch.rows.find((r) => r.galaxusOrderLineId === "gx-line-1")?.stockxOrderNumber).toBe(A);
    expect(mem.tables.galaxusStockxMatch.rows).toHaveLength(2);
    // Next pair of the same pass (empty unit) buys and links normally.
    await run(3, state, pass);
    expect(state[pairKey(pair(3))]!.status).toBe("bought");
    expect(halted()).toBe(false);
  });

  it("second surplus in the same pass: HALT", async () => {
    const state: Record<string, PairState> = {};
    const pass: SurplusPass = { count: 0 };
    await run(1, state, pass);
    expect(halted()).toBe(false);
    await run(2, state, pass);
    expect(pass.count).toBe(2);
    expect(halted()).toBe(true);
    expect(fs.readFileSync(HALT_FILE, "utf8")).toMatch(/second surplus/);
    // Both surplus pairs are written down even though the second one halted.
    expect(state[pairKey(pair(2))]!.reason).toMatch(/^surplus /);
    expect(edge.ntfy.some((n) => n.priority === "high")).toBe(true);
  });

  it("a new pass starts again at zero", async () => {
    const state: Record<string, PairState> = {};
    await run(1, state, { count: 0 });
    await run(2, state, { count: 0 });
    expect(halted()).toBe(false);
  });

  it("no pass counter given: fail closed, the first surplus halts", async () => {
    await run(1, {}, undefined);
    expect(halted()).toBe(true);
  });

  it("any other link refusal still halts at once (claimed by another channel)", async () => {
    await mem.prisma.decathlonStockxMatch.create({
      data: { decathlonOrderId: "dc-1", decathlonOrderLineId: "dc-line-1", stockxOrderNumber: "03-FRESH00001", stockxOrderId: "03-FRESH00001", stockxStatus: "ORDERED", decathlonQuantity: 1 },
    });
    const state: Record<string, PairState> = {};
    await run(3, state, { count: 0 });
    expect(halted()).toBe(true);
    expect(fs.readFileSync(HALT_FILE, "utf8")).toMatch(/link_fail/);
  });
});
