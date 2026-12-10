import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  tables: true,
  units: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
  eventWhere: null as unknown,
  moduleEnabled: false,
  stockReads: 0,
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    $queryRaw: async () => [{ ok: db.tables ? "OrderBookUnit" : null }],
    orderBookUnit: {
      findMany: async () => db.units,
      aggregate: async () => ({ _max: { lastSeenAt: new Date("2026-12-10T09:58:00Z") } }),
    },
    orderBookEvent: {
      findMany: async (args: { where: unknown }) => {
        db.eventWhere = args.where;
        return db.events;
      },
    },
  },
}));
vi.mock("@/lib/orderbook/sync", () => ({
  syncOrderBook: async () => {
    throw new Error("the wall screen must never ask the channels");
  },
  getLastSyncReport: () => null,
  observeAll: async () => {
    throw new Error("the wall screen must never ask the channels");
  },
}));
vi.mock("@/lib/warehouse/config", () => ({ isWarehouseModuleEnabled: () => db.moduleEnabled }));
vi.mock("@/lib/warehouse/db", () => ({ getWarehouseDb: async () => ({}) }));
vi.mock("@/lib/warehouse/sales", () => ({
  listSaleCandidates: async () => {
    db.stockReads += 1;
    throw new Error("tables de l'entrepôt absentes");
  },
  listActiveAllocations: async () => [],
}));

import { isPartnerShipped, readTvBoard, tvGroupOf } from "./source";

const NOW = new Date("2026-12-10T10:00:00Z");

const unit = (patch: Record<string, unknown>) => ({
  id: "u",
  channel: "SHOPIFY",
  orderRef: "#1001",
  orderKey: "1001",
  channelOrderId: null,
  lineRef: "L1",
  unitIndex: 0,
  productName: "Modèle",
  sizeLabel: "EU 42",
  gtin: null,
  sku: null,
  imageUrl: null,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderedAt: new Date("2026-12-09T10:00:00Z"),
  state: "ORDERED",
  supplierName: null,
  supplierRef: null,
  tracking: null,
  eta: null,
  purchasedAt: null,
  supplyCancelledAt: null,
  ...patch,
});

beforeEach(() => {
  db.tables = true;
  db.units = [];
  db.events = [];
  db.eventWhere = null;
  db.moduleEnabled = false;
  db.stockReads = 0;
});

describe("channel groups of the wall screen", () => {
  it("folds both Galaxus doors into one and keeps any other channel under its own name", () => {
    expect(tvGroupOf("SHOPIFY")).toBe("SHOPIFY");
    expect(tvGroupOf("GALAXUS_DIRECT")).toBe("GALAXUS");
    expect(tvGroupOf("GALAXUS_WAREHOUSE")).toBe("GALAXUS");
    expect(tvGroupOf("DECATHLON")).toBe("Decathlon");
  });

  it("NER lines of Galaxus are not ours; everything else is", () => {
    expect(isPartnerShipped({ channel: "GALAXUS_DIRECT", sku: "NER_194513843725" })).toBe(true);
    expect(isPartnerShipped({ channel: "GALAXUS_WAREHOUSE", sku: " ner_1" })).toBe(true);
    expect(isPartnerShipped({ channel: "GALAXUS_DIRECT", sku: "STX_198689558940" })).toBe(false);
    expect(isPartnerShipped({ channel: "GALAXUS_DIRECT", sku: null })).toBe(false);
    expect(isPartnerShipped({ channel: "SHOPIFY", sku: "NER_1" })).toBe(false);
  });
});

describe("reading the wall screen", () => {
  it("answers nothing when the order book is not installed", async () => {
    db.tables = false;
    expect(await readTvBoard(NOW)).toBeNull();
  });

  it("builds the counters from the book alone, without the channels and without the labelled stock", async () => {
    db.units = [
      unit({ id: "a", lineRef: "La", state: "ORDERED" }),
      unit({ id: "b", lineRef: "Lb", state: "ARRIVED", supplierName: "STOCKX", supplierRef: "S-1" }),
      unit({ id: "c", lineRef: "Lc", state: "PICKED" }),
      unit({ id: "d", lineRef: "Ld", state: "IN_STOCK" }),
      unit({ id: "e", lineRef: "Le", channel: "GALAXUS_DIRECT", state: "IN_TRANSIT", supplierName: "STOCKX", supplierRef: "S-2", tracking: "1Z1", eta: new Date("2026-12-10T15:00:00Z") }),
      unit({ id: "f", lineRef: "Lf", channel: "GALAXUS_WAREHOUSE", state: "ORDERED", orderedAt: new Date("2026-11-01T10:00:00Z") }),
      unit({ id: "n", lineRef: "Ln", channel: "GALAXUS_DIRECT", state: "ORDERED", sku: "NER_1", orderedAt: new Date("2026-11-01T10:00:00Z") }),
    ];
    db.events = [
      { unitId: "x", at: new Date("2026-12-10T08:00:00Z"), unit: { channel: "SHOPIFY", sku: null } },
      { unitId: "y", at: new Date("2026-12-09T08:00:00Z"), unit: { channel: "GALAXUS_DIRECT", sku: "STX_1" } },
      { unitId: "z", at: new Date("2026-12-10T08:30:00Z"), unit: { channel: "GALAXUS_DIRECT", sku: "NER_2" } },
    ];
    const b = await readTvBoard(NOW);
    expect(b).not.toBeNull();
    expect(b!.counters.toPick.split).toEqual([{ code: "SHOPIFY", label: "Shopify", count: 1 }, { code: "GALAXUS", label: "Galaxus", count: 0 }]);
    expect(b!.counters.toPack.total).toBe(2);
    expect(b!.counters.toBuy.split.map((g) => g.count)).toEqual([1, 1]);
    expect(b!.counters.late.split.map((g) => g.count)).toEqual([0, 1]);
    expect(b!.counters.shippedToday.total).toBe(1);
    expect(b!.throughput).toMatchObject({ today: 1, yesterday: 1, yesterdaySameTime: 1 });
    expect(b!.arrivals.today).toEqual({ pairs: 1, parcels: 1 });
    expect(b!.lines.map((l) => l.orderRef)).not.toContain(undefined);
    expect(b!.lines.some((l) => l.key.includes(":Ln:"))).toBe(false);
    expect(b!.dataAt).toBe("2026-12-10T09:58:00.000Z");
    expect(b!.warnings).toEqual([]);
    expect(db.stockReads).toBe(0);
    // Only units seen open before they left: history loaded already gone is not today's work.
    expect(db.eventWhere).toMatchObject({ kind: "STATE", toState: { in: ["LABELLED", "HANDED_OVER", "CONFIRMED", "DELIVERED"] } });
    expect((db.eventWhere as { fromState: { in: string[] } }).fromState.in).not.toContain("CANCELLED");
  });

  it("still answers when the labelled stock cannot be read, and says so", async () => {
    db.moduleEnabled = true;
    db.units = [unit({ id: "a", state: "ARRIVED", gtin: "4066749999999" })];
    const b = await readTvBoard(NOW);
    expect(db.stockReads).toBe(1);
    expect(b!.counters.toPack.total).toBe(1);
    expect(b!.warnings).toEqual(["Stock étiqueté illisible."]);
  });
});
