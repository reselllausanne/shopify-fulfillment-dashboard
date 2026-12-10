import { describe, expect, it } from "vitest";
import type { OpsTaskDto } from "@/lib/ops/opsTasks";
import { indexTasks, isOurSupply, issueOf, reasonWords, taskFor } from "../todo";

describe("the buyer's reason codes in words", () => {
  it("translates the codes it knows, the rebuy ones too, and leaves plain words alone", () => {
    expect(reasonWords("warehouse_out_of_queue")).toMatch(/hors de la file/);
    expect(reasonWords("no_awb")).toBe("Achat StockX confirmé, aucun numéro de colis reçu.");
    expect(reasonWords("rebuy_no_sellers")).toBe("Rachat après annulation : aucun vendeur sur stockx à cette taille.");
    expect(reasonWords("Trop cher")).toBe("Trop cher");
    expect(reasonWords("some_new_code")).toBe("some new code");
  });
});

const now = new Date("2026-12-09T12:00:00Z");
const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
const unit = (patch: Partial<Parameters<typeof issueOf>[0]> = {}) => ({
  state: "ORDERED",
  orderedAt: ago(2),
  supplierRef: null,
  supplierName: null,
  tracking: null,
  eta: null,
  purchasedAt: null,
  supplyCancelledAt: null,
  ...patch,
});

describe("why an order needs a person today", () => {
  it("names the pairs nobody bought and the purchases that fell through", () => {
    expect(issueOf(unit(), now)).toMatchObject({ kind: "TO_BUY", text: "Pas encore achetée, commandée il y a 2 j." });
    expect(issueOf(unit({ orderedAt: now }), now)).toMatchObject({ kind: "TO_BUY", text: "Pas encore achetée." });
    expect(issueOf(unit({ supplyCancelledAt: ago(1), supplierRef: "03-1" }), now)?.kind).toBe("SUPPLIER_CANCELLED");
  });

  it("waits for a purchase, then asks after two weeks without a parcel number", () => {
    expect(issueOf(unit({ state: "BOUGHT", purchasedAt: ago(3), supplierName: "STOCKX" }), now)).toBeNull();
    expect(issueOf(unit({ state: "BOUGHT", orderedAt: ago(16), purchasedAt: ago(15), supplierName: "STOCKX" }), now)).toMatchObject({ kind: "NO_TRACKING", text: "Achetée il y a 15 j (STOCKX), toujours sans numéro de colis." });
  });

  it("flags a promised delivery that passed and an order open too long, but not a pair already here", () => {
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", eta: ago(2) }), now)?.kind).toBe("LATE");
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", eta: ago(0.5) }), now)).toBeNull();
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", orderedAt: ago(25) }), now)).toMatchObject({ kind: "OLD", text: "Commande ouverte depuis 25 j." });
    expect(issueOf(unit({ state: "IN_STOCK", orderedAt: ago(25) }), now)).toBeNull();
  });
});

const task = (patch: Partial<OpsTaskDto>): OpsTaskDto =>
  ({
    id: "t",
    type: "buyer_refused",
    reason: "Trop cher",
    severity: "normal",
    channel: "shopify",
    orderRef: "#8101",
    lineKey: "shopify:123",
    unitIndex: 0,
    lineId: "123",
    galaxusOrderId: null,
    product: { name: "", variant: "", sku: "", size: "", ean: "", hue: 0 },
    orderCreatedAt: now.toISOString(),
    ageHours: 1,
    slaHours: 24,
    cause: "",
    explanation: "",
    suggestedAction: "",
    actions: ["release"],
    ownerRole: "logistics",
    numbers: { sellChf: 200, bestBuyChf: 230, bestLane: "STANDARD", gapPct: -15, liveLanes: null, checkedAt: null },
    rank: 1,
    express: false,
    stockxOrderNumber: null,
    links: { dashboard: "", shopifyAdmin: null },
    history: [],
    ...patch,
  }) as OpsTaskDto;

describe("the buyer's word on a unit of the book", () => {
  it("finds a Shopify task by line item, a Galaxus task by line and unit, and falls back on the order", () => {
    const idx = indexTasks([
      task({}),
      task({ channel: "galaxus_dd", orderRef: "215746777", lineKey: "galaxus:L9:1", lineId: "L9", unitIndex: 1, reason: "Pas de vendeur", rank: 2 }),
      task({ channel: "galaxus_wh", orderRef: "210096829", lineKey: "galaxus:210096829:0", lineId: null, reason: "Introuvable", rank: 3 }),
    ]);
    expect(taskFor({ channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/123", unitIndex: 1, orderRef: "#8101" }, idx)?.reason).toBe("Trop cher");
    expect(taskFor({ channel: "GALAXUS_DIRECT", lineRef: "L9", unitIndex: 1, orderRef: "215746777" }, idx)?.reason).toBe("Pas de vendeur");
    expect(taskFor({ channel: "GALAXUS_DIRECT", lineRef: "L9", unitIndex: 0, orderRef: "215746777" }, idx)?.reason).toBe("Pas de vendeur");
    expect(taskFor({ channel: "GALAXUS_WAREHOUSE", lineRef: "L77", unitIndex: 0, orderRef: "210096829" }, idx)?.reason).toBe("Introuvable");
    expect(taskFor({ channel: "DECATHLON", lineRef: "D1", unitIndex: 0, orderRef: "D-1" }, idx)).toBeNull();
    expect(taskFor({ channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/123", unitIndex: 0, orderRef: "#8101" }, idx)).toMatchObject({ sellChf: 200, bestBuyChf: 230, gapPct: -15 });
  });
});

describe("isOurSupply: partner lines are not ours to buy or track", () => {
  it("keeps StockX and unkeyed Galaxus lines, every Shopify line", () => {
    expect(isOurSupply({ channel: "GALAXUS", sku: "STX_198689558940" })).toBe(true);
    expect(isOurSupply({ channel: "GALAXUS", sku: null })).toBe(true);
    expect(isOurSupply({ channel: "SHOPIFY", sku: "NER_1" })).toBe(true);
  });
  it("leaves NER and other partner lines out", () => {
    expect(isOurSupply({ channel: "GALAXUS", sku: "NER_194513843725" })).toBe(false);
    expect(isOurSupply({ channel: "GALAXUS", sku: "REI_123" })).toBe(false);
  });
});
