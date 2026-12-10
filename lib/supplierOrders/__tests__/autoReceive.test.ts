import { readFileSync } from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

// The order book is told only when a line bought for a customer closes: a spy here, its own tests elsewhere.
const book = vi.hoisted(() => ({ sync: vi.fn(async () => ({ available: true, written: 1, cancelled: 0, skipped: [], errors: [], held: 0, holdErrors: [] })) }));
vi.mock("../book", () => ({ syncOrderToBook: book.sync }));

// receiveUnit's own transaction is the warehouse's business: replaced by a finished reception.
const reception = vi.hoisted(() => ({
  result: {
    unit: { id: "U-WIRED", itemGtin: "0195866123456", itemSizeLabel: "EU 42.5" },
    print: { status: "NOT_QUEUED" },
    taskId: null,
    line: null,
    exception: null,
    opKey: "rcv-12345678",
    replayed: false,
  },
}));
vi.mock("@/lib/warehouse/operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/warehouse/operations")>()),
  runOperation: vi.fn(async () => reception.result),
}));

import { receiveUnit } from "@/lib/warehouse/batches";
import { runOperation } from "@/lib/warehouse/operations";
import { setReceivedUnitListener } from "@/lib/warehouse/receiveHook";
import {
  closeSupplierLineFromReceivedUnit,
  gtinVariants,
  orderRefsIn,
  parseSize,
  rankCandidates,
  receiveOnSupplierOrder,
  receptionFromSupplier,
  sameSupplier,
  sizeVerdict,
  type CandidateLine,
} from "../autoReceive";

const NOW = new Date("2026-12-10T15:00:00Z");

// ───────────────────────────── A database in memory ─────────────────────────────

type Order = { id: string; reference: string; status: string; supplierName: string; orderedAt: Date | null; createdAt: Date; history: unknown[]; receivedAt: Date | null };
type Line = { id: string; orderId: string; lineNo: number; status: string; quantity: number; sizeLabel: string | null; gtin: string | null; orderBookUnitId: string | null; receivedAt: Date | null };
type Receipt = { orderId: string; lineId: string; warehouseUnitId: string; batchId: string | null; batchRef: string | null; receivedBy: string | null; receivedAt: Date };
type Unit = {
  gtin: string | null;
  sizeLabel: string | null;
  sizeSystem: string | null;
  sizeEu: string | null;
  sizeUs: string | null;
  aliases: string[];
  batchId: string | null;
  batchRef: string | null;
  flow: string | null;
  ownerKind: string | null;
  supplierName: string | null;
  sourceDocRef: string | null;
  title: string | null;
};

/** A pair of Dunk Low EU 42.5 received in a « Fournisseur » batch owned by Resell (its barcode as EAN-13). */
const UNIT: Unit = {
  gtin: "0195866123456",
  sizeLabel: "EU 42.5",
  sizeSystem: "EU",
  sizeEu: "42.5",
  sizeUs: "9",
  aliases: [],
  batchId: "B1",
  batchRef: "REC-AUB-20261210-001",
  flow: "SUPPLIER",
  ownerKind: "OWN",
  supplierName: null,
  sourceDocRef: null,
  title: null,
};

const order = (id: string, patch: Partial<Order> = {}): Order => ({
  id,
  reference: `CF-202612${id.slice(1).padStart(2, "0")}-01`,
  status: "SHIPPED",
  supplierName: "Fournisseur Chine",
  orderedAt: new Date("2026-12-01T10:00:00Z"),
  createdAt: new Date("2026-12-01T09:00:00Z"),
  history: [],
  receivedAt: null,
  ...patch,
});

/** The line keeps the barcode as the order book had it: UPC-12, no leading zero. */
const line = (id: string, orderId: string, patch: Partial<Line> = {}): Line => ({
  id,
  orderId,
  lineNo: 1,
  status: "OPEN",
  quantity: 1,
  sizeLabel: "42.5",
  gtin: "195866123456",
  orderBookUnitId: null,
  receivedAt: null,
  ...patch,
});

function fakeDb(seed: { orders?: Order[]; lines?: Line[]; unit?: Partial<Unit> | null; tables?: boolean } = {}) {
  const state = {
    orders: seed.orders ?? [],
    lines: seed.lines ?? [],
    receipts: [] as Receipt[],
    unit: seed.unit === null ? null : { ...UNIT, ...seed.unit },
    tables: seed.tables ?? true,
    calls: [] as string[],
    /** Runs right after the candidate lines are read: another scan taking a line meanwhile. */
    afterCandidates: null as null | (() => void),
  };
  const orderOf = (l: Line) => state.orders.find((o) => o.id === l.orderId) as Order;
  const db = {
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      if (q.sql.includes("to_regclass")) {
        state.calls.push("tables?");
        return [{ ok: state.tables ? "SupplierPurchaseOrderReceipt" : null }];
      }
      if (q.sql.includes('FROM "WarehouseUnit"')) {
        state.calls.push("unit");
        return state.unit ? [state.unit] : [];
      }
      if (q.sql.includes("FOR UPDATE")) {
        state.calls.push(`lock ${String(q.values[0])}`);
        return state.orders.some((o) => o.id === q.values[0]) ? [{ id: q.values[0] }] : [];
      }
      throw new Error(`unexpected query: ${q.sql.slice(0, 80)}`);
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    supplierPurchaseOrderLine: {
      findMany: async ({ where }: { where: { status: string; gtin: { in: string[] }; order: { status: { in: string[] } } } }) => {
        state.calls.push("candidates");
        const rows = state.lines
          .filter((l) => l.status === where.status && l.gtin !== null && where.gtin.in.includes(l.gtin) && where.order.status.in.includes(orderOf(l).status))
          .map((l) => {
            const o = orderOf(l);
            return { id: l.id, orderId: l.orderId, lineNo: l.lineNo, quantity: l.quantity, sizeLabel: l.sizeLabel, order: { reference: o.reference, orderedAt: o.orderedAt, createdAt: o.createdAt, supplier: { name: o.supplierName } } };
          });
        state.afterCandidates?.();
        return rows;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Line> }) => Object.assign(state.lines.find((l) => l.id === where.id) as Line, data),
    },
    supplierPurchaseOrder: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const o = state.orders.find((x) => x.id === where.id);
        if (!o) return null;
        const lines = state.lines
          .filter((l) => l.orderId === o.id)
          .map((l) => ({ id: l.id, lineNo: l.lineNo, status: l.status, quantity: l.quantity, orderBookUnitId: l.orderBookUnitId, _count: { receipts: state.receipts.filter((r) => r.lineId === l.id).length } }));
        return { id: o.id, reference: o.reference, status: o.status, history: o.history, lines };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Order> }) => Object.assign(state.orders.find((o) => o.id === where.id) as Order, data),
    },
    supplierPurchaseOrderReceipt: {
      // The unique index on the pair's warehouse id, as Postgres applies it with ON CONFLICT DO NOTHING.
      createMany: async ({ data, skipDuplicates }: { data: Receipt[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const r of data) {
          if (state.receipts.some((x) => x.warehouseUnitId === r.warehouseUnitId)) {
            if (!skipDuplicates) throw new Error("Unique constraint failed on the fields: (`warehouseUnitId`)");
            continue;
          }
          state.receipts.push(r);
          count += 1;
        }
        return { count };
      },
    },
  };
  return { db: db as unknown as PrismaClient, state };
}

const receive = (db: PrismaClient, unitId: string) => receiveOnSupplierOrder(db, { unitId, batchId: "B1", actor: "logistics" }, NOW);

let logged: MockInstance<typeof console.error>;
beforeEach(() => {
  book.sync.mockClear();
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logged.mockRestore();
});

// ───────────────────────────── Rules ─────────────────────────────

describe("matching rules", () => {
  it("finds a barcode whatever its leading zeros (EAN-13, UPC-12, GTIN-14)", () => {
    const forms = gtinVariants(["0195866123456"]);
    expect(forms).toEqual(expect.arrayContaining(["195866123456", "0195866123456", "00195866123456"]));
    expect(gtinVariants(["195866123456"])).toEqual(forms);
    expect(gtinVariants([null, "", "12-34", "123"])).toEqual([]);
  });

  it("compares sizes of the same system only, and lets the barcode decide when nothing compares", () => {
    const pair = [parseSize("EU 42.5", "EU"), parseSize("42.5", "EU"), parseSize("9", "US")].filter((s) => s !== null);
    expect(sizeVerdict("42.5", pair)).toBe("match");
    expect(sizeVerdict("EU 42,5", pair)).toBe("match");
    expect(sizeVerdict("US 9", pair)).toBe("match");
    expect(sizeVerdict("43", pair)).toBe("mismatch");
    expect(sizeVerdict("US 10", pair)).toBe("mismatch");
    expect(sizeVerdict("M", pair)).toBe("unknown");
    expect(sizeVerdict(null, pair)).toBe("unknown");
    expect(sizeVerdict("UK 8", pair)).toBe("unknown");
    expect(sizeVerdict("42⅔", [parseSize("42 2/3")].filter((s) => s !== null))).toBe("match");
    expect(sizeVerdict("42.5", [parseSize("42 2/3")].filter((s) => s !== null))).toBe("mismatch");
  });

  it("reads the batch's supplier loosely, whole words only", () => {
    expect(sameSupplier(null, "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("  ", "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("fournisseur chine", "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("Chine", "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("StockX", "Fournisseur Chine")).toBe(false);
    expect(sameSupplier("lin", "Berlin Shoes")).toBe(false);
  });

  it("takes our receptions from a supplier only, and the supplier-order references written on the batch", () => {
    expect(orderRefsIn("Facture cf-20261201-01 et CF-20261202-03", null)).toEqual(["CF-20261201-01", "CF-20261202-03"]);
    expect(orderRefsIn(null, "Arrivage Chine")).toEqual([]);
    expect(receptionFromSupplier({ flow: "SUPPLIER", ownerKind: "OWN" }, [])).toBe(true);
    expect(receptionFromSupplier({ flow: "SUPPLIER", ownerKind: "PARTNER" }, [])).toBe(false);
    expect(receptionFromSupplier({ flow: "CONSIGNMENT", ownerKind: "PARTNER" }, ["CF-20261201-01"])).toBe(false);
    expect(receptionFromSupplier({ flow: "OWN_STOCK", ownerKind: "OWN" }, [])).toBe(false);
    expect(receptionFromSupplier({ flow: "OWN_STOCK", ownerKind: "OWN" }, ["CF-20261201-01"])).toBe(true);
  });

  it("ranks the order named on the batch first, then the oldest order", () => {
    const cand = (id: string, reference: string, orderedAt: string, patch: Partial<CandidateLine> = {}): CandidateLine => ({
      id,
      orderId: id,
      reference,
      lineNo: 1,
      quantity: 1,
      sizeLabel: "42.5",
      supplierName: "Fournisseur Chine",
      orderedAt: new Date(orderedAt),
      createdAt: new Date(orderedAt),
      ...patch,
    });
    const lines = [cand("new", "CF-20261205-01", "2026-12-05"), cand("old", "CF-20261201-01", "2026-12-01"), cand("wrong", "CF-20261130-01", "2026-11-30", { sizeLabel: "44" })];
    const sizes = [parseSize("EU 42.5")].filter((s) => s !== null);
    expect(rankCandidates(lines, { sizes }).map((l) => l.id)).toEqual(["old", "new"]);
    expect(rankCandidates(lines, { sizes, refs: ["CF-20261205-01"] }).map((l) => l.id)).toEqual(["new", "old"]);
    expect(rankCandidates(lines, { sizes, supplierName: "StockX" })).toEqual([]);
  });
});

// ───────────────────────────── Reception ─────────────────────────────

describe("a pair received at the warehouse closes its supplier-order line by itself", () => {
  it("counts the same pair once, however many times its reception runs", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { quantity: 2 })] });
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L1", received: 1, quantity: 2, lineClosed: false, orderClosed: false });
    expect(await receive(db, "U1")).toEqual({ status: "already" });
    expect(state.receipts).toHaveLength(1);
    expect(state.receipts[0]).toMatchObject({ orderId: "O1", lineId: "L1", warehouseUnitId: "U1", batchId: "B1", batchRef: "REC-AUB-20261210-001", receivedBy: "logistics", receivedAt: NOW });
    expect(state.lines[0].status).toBe("OPEN");
    expect(state.orders[0].history).toHaveLength(1);
  });

  it("a line of two is received with its second pair, and the order once nothing is expected", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { quantity: 2 })] });
    await receive(db, "U1");
    expect(await receive(db, "U2")).toMatchObject({ status: "received", received: 2, quantity: 2, lineClosed: true, orderClosed: true, reference: "CF-20261201-01" });
    expect(state.receipts.map((r) => r.warehouseUnitId)).toEqual(["U1", "U2"]);
    expect(state.lines[0]).toMatchObject({ status: "RECEIVED", receivedAt: NOW });
    expect(state.orders[0]).toMatchObject({ status: "RECEIVED", receivedAt: NOW });
    expect(state.orders[0].history).toEqual([
      expect.objectContaining({ action: "RECEIVE_AUTO", by: "logistics", from: "SHIPPED", to: "SHIPPED", note: "Ligne 1 : 1/2 reçue, lot REC-AUB-20261210-001." }),
      expect.objectContaining({ action: "RECEIVE_AUTO", from: "SHIPPED", to: "RECEIVED", note: "Ligne 1 : 2/2 reçues, lot REC-AUB-20261210-001 : commande reçue." }),
    ]);
    // A third pair of the same model has no line left: nothing written.
    expect(await receive(db, "U3")).toEqual({ status: "skipped", reason: "NO_LINE" });
    expect(state.receipts).toHaveLength(2);
  });

  it("keeps the order on its way while another line is still expected", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1"), line("L2", "O1", { lineNo: 2, gtin: "195866999999" })] });
    expect(await receive(db, "U1")).toMatchObject({ lineClosed: true, orderClosed: false });
    expect(state.orders[0].status).toBe("SHIPPED");
    expect(state.lines.map((l) => l.status)).toEqual(["RECEIVED", "OPEN"]);
  });

  it("a pair of another size closes nothing (its barcode typed on the wrong line)", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { sizeLabel: "43" })] });
    expect(await receive(db, "U1")).toEqual({ status: "skipped", reason: "NO_LINE" });
    expect(state.receipts).toEqual([]);
    expect(state.lines[0].status).toBe("OPEN");
    expect(state.calls.some((c) => c.startsWith("lock"))).toBe(false);
  });

  it("without an open line, nothing happens", async () => {
    for (const seed of [
      { orders: [order("O1")], lines: [] },
      { orders: [order("O1")], lines: [line("L1", "O1", { status: "RECEIVED" })] },
      { orders: [order("O1")], lines: [line("L1", "O1", { status: "CANCELLED" })] },
      { orders: [order("O1", { status: "DRAFT" })], lines: [line("L1", "O1")] },
      { orders: [order("O1", { status: "CANCELLED" })], lines: [line("L1", "O1")] },
      { orders: [order("O1")], lines: [line("L1", "O1", { gtin: "195866999999" })] },
    ]) {
      const { db, state } = fakeDb(seed);
      expect(await receive(db, "U1")).toEqual({ status: "skipped", reason: "NO_LINE" });
      expect(state.receipts).toEqual([]);
      expect(state.orders[0].history).toEqual([]);
    }
  });

  it("a depositor's pair, or a reception that is not from a supplier, never closes our order", async () => {
    for (const unit of [
      { flow: "CONSIGNMENT", ownerKind: "PARTNER" },
      { flow: "SUPPLIER", ownerKind: "PARTNER" },
      { flow: "OWN_STOCK", ownerKind: "OWN" },
    ]) {
      const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit });
      expect(await receive(db, "U1")).toEqual({ status: "skipped", reason: "NOT_SUPPLIER_BATCH" });
      expect(state.calls).not.toContain("candidates");
      expect(state.receipts).toEqual([]);
    }
  });

  it("« Stock Resell » counts when its document names the supplier order", async () => {
    const { db } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit: { flow: "OWN_STOCK", sourceDocRef: "CF-20261201-01" } });
    expect(await receive(db, "U1")).toMatchObject({ status: "received", orderId: "O1" });
  });

  it("follows the batch's supplier when it names one", async () => {
    const other = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit: { supplierName: "StockX" } });
    expect(await receive(other.db, "U1")).toEqual({ status: "skipped", reason: "NO_LINE" });
    const same = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit: { supplierName: "chine" } });
    expect(await receive(same.db, "U1")).toMatchObject({ status: "received", orderId: "O1" });
  });

  it("serves the oldest order first, the order named on the batch before it", async () => {
    const seed = () => ({
      orders: [order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") }), order("O1")],
      lines: [line("L2", "O2"), line("L1", "O1")],
    });
    const oldest = fakeDb(seed());
    expect(await receive(oldest.db, "U1")).toMatchObject({ orderId: "O1", lineId: "L1" });
    const named = fakeDb({ ...seed(), unit: { sourceDocRef: "Facture CF-20261202-01" } });
    expect(await receive(named.db, "U1")).toMatchObject({ orderId: "O2", lineId: "L2" });
  });

  it("a line another scan filled meanwhile is left for the next one", async () => {
    const { db, state } = fakeDb({ orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })], lines: [line("L1", "O1"), line("L2", "O2")] });
    state.afterCandidates = () => {
      state.lines[0].status = "RECEIVED";
    };
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L2" });
    expect(state.receipts.map((r) => r.lineId)).toEqual(["L2"]);
  });

  it("the customer pair a closed line bought is told to the order book", async () => {
    const { db } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { orderBookUnitId: "OB-1" })] });
    await receive(db, "U1");
    expect(book.sync).toHaveBeenCalledTimes(1);
    expect(book.sync).toHaveBeenCalledWith(db, "O1", "logistics", {}, NOW);
    // A line for the shelves: the order book has nothing to hear.
    const shelf = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    await receive(shelf.db, "U1");
    expect(book.sync).toHaveBeenCalledTimes(1);
  });

  it("does nothing before the migration ran", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], tables: false });
    expect(await receive(db, "U1")).toEqual({ status: "skipped", reason: "NO_TABLES" });
    expect(state.calls).toEqual(["tables?"]);
  });
});

// ───────────────────────────── Never in the reception's way ─────────────────────────────

describe("the reception is never broken nor slowed", () => {
  it("a failure is one log line and an outcome, never a throw", async () => {
    const { db } = fakeDb();
    (db as unknown as { $queryRaw: () => Promise<never> }).$queryRaw = async () => {
      throw new Error("\nInvalid `prisma.$queryRaw()` invocation:\n\n\nCan't reach database server at `db:5432`");
    };
    const outcome = await closeSupplierLineFromReceivedUnit(db, { unitId: "U1", batchId: "B1" }, { now: NOW });
    expect(outcome).toEqual({ status: "error", message: "Can't reach database server at `db:5432`" });
    expect(logged).toHaveBeenCalledTimes(1);
    const text = String(logged.mock.calls[0][0]);
    expect(text).not.toContain("\n");
    expect(text).toContain("U1");
  });

  it("stops waiting after its time; the work finishes on its own", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = db.$queryRaw.bind(db) as unknown as (q: unknown) => Promise<unknown>;
    (db as unknown as { $queryRaw: (q: unknown) => Promise<unknown> }).$queryRaw = async (q) => {
      await gate;
      return read(q);
    };
    expect(await closeSupplierLineFromReceivedUnit(db, { unitId: "U1", batchId: "B1" }, { now: NOW, waitMs: 5 })).toEqual({ status: "pending" });
    expect(state.receipts).toEqual([]);
    release();
    await vi.waitFor(() => expect(state.receipts).toHaveLength(1));
    expect(state.lines[0].status).toBe("RECEIVED");
  });
});

describe("plugged into the warehouse reception (lib/warehouse/receiveHook.ts)", () => {
  // What app/api/warehouse/[...path]/route.ts does once, at load.
  beforeEach(() => setReceivedUnitListener((db, facts) => closeSupplierLineFromReceivedUnit(db, facts)));
  afterEach(() => setReceivedUnitListener(null));

  it("the warehouse API route plugs the supplier orders in", () => {
    const route = readFileSync(path.resolve(__dirname, "../../../app/api/warehouse/[...path]/route.ts"), "utf8");
    expect(route).toMatch(/setReceivedUnitListener\([^;]*closeSupplierLineFromReceivedUnit/);
  });

  it("receiveUnit returns the reception even when the supplier side fails", async () => {
    const { db } = fakeDb();
    (db as unknown as { $queryRaw: () => Promise<never> }).$queryRaw = async () => {
      throw new Error("boom");
    };
    const result = await receiveUnit(db, { opKey: "rcv-12345678", batchId: "B1", itemId: "I1" }, { role: "logistics", operatorId: null, stationId: null });
    expect(result).toBe(reception.result);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toContain("U-WIRED");
  });

  it("receiveUnit answers a replayed reception stored without its pair, and tells nobody", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    const stored = { opKey: "rcv-12345678", replayed: true };
    vi.mocked(runOperation).mockResolvedValueOnce(stored as never);
    await expect(receiveUnit(db, { opKey: "rcv-12345678", batchId: "B1", itemId: "I1" }, { role: "logistics", operatorId: null, stationId: null })).resolves.toBe(stored);
    expect(state.calls).toEqual([]);
    expect(state.receipts).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("receiveUnit hands the received pair to the supplier side", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    await receiveUnit(db, { opKey: "rcv-12345678", batchId: "B1", itemId: "I1" }, { role: "logistics", operatorId: null, stationId: null });
    expect(state.receipts).toEqual([expect.objectContaining({ warehouseUnitId: "U-WIRED", lineId: "L1", batchId: "B1", receivedBy: "logistics" })]);
    expect(logged).not.toHaveBeenCalled();
  });
});
