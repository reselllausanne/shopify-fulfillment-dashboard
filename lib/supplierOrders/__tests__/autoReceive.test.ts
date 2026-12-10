import { readFileSync } from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

// The order book is told only when a line bought for a customer closes: a spy here, its own tests elsewhere.
const book = vi.hoisted(() => ({ sync: vi.fn(async () => ({ available: true, written: 1, cancelled: 0, skipped: [], errors: [], held: 0, holdErrors: [] })) }));
vi.mock("../book", () => ({ syncOrderToBook: book.sync }));

// receiveUnit's and voidReceivedScan's own transactions are the warehouse's business: replaced by a finished gesture.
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

import { receiveUnit, voidReceivedScan } from "@/lib/warehouse/batches";
import { runOperation } from "@/lib/warehouse/operations";
import { setReceivedUnitListener, setVoidedUnitListener } from "@/lib/warehouse/receiveHook";
import {
  BY_HAND_DAYS,
  closeSupplierLineFromReceivedUnit,
  gtinVariants,
  lineAfterUndo,
  orderRefsIn,
  parseSize,
  rankCandidates,
  receiveOnSupplierOrder,
  receptionFromSupplier,
  sameSupplier,
  sizeVerdict,
  undoReceiptOfVoidedUnit,
  undoSupplierReceiptOfVoidedUnit,
  type CandidateLine,
} from "../autoReceive";
import { reopenedStatus } from "../status";
import { foldName, namesSupplier } from "../supplierName";

const NOW = new Date("2026-12-10T15:00:00Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const minutesLater = (n: number) => new Date(NOW.getTime() + n * 60_000);
const CTX = { role: "logistics" as const, operatorId: null, stationId: null };

// ───────────────────────────── A database in memory ─────────────────────────────

type Entry = Record<string, unknown>;
type Order = {
  id: string;
  reference: string;
  status: string;
  supplierName: string;
  orderedAt: Date | null;
  createdAt: Date;
  paidAt: Date | null;
  shippedAt: Date | null;
  history: Entry[];
  receivedAt: Date | null;
};
type Line = { id: string; orderId: string; lineNo: number; status: string; quantity: number; sizeLabel: string | null; gtin: string | null; orderBookUnitId: string | null; receivedAt: Date | null };
type Receipt = { id: string; orderId: string; lineId: string; warehouseUnitId: string; batchId: string | null; batchRef: string | null; receivedBy: string | null; receivedAt: Date };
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

/** An order sent, paid and shipped (O1 → CF-20261201-01, O2 → CF-20261202-01). */
const order = (id: string, patch: Partial<Order> = {}): Order => ({
  id,
  reference: `CF-202612${id.slice(1).padStart(2, "0")}-01`,
  status: "SHIPPED",
  supplierName: "Fournisseur Chine",
  orderedAt: new Date("2026-12-01T10:00:00Z"),
  createdAt: new Date("2026-12-01T09:00:00Z"),
  paidAt: new Date("2026-12-02T10:00:00Z"),
  shippedAt: new Date("2026-12-04T10:00:00Z"),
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

/** A line marked received by hand (« Marquer reçu (secours) ») two days ago, none of its pairs scanned. */
const handLine = (id: string, orderId: string, patch: Partial<Line> = {}): Line => line(id, orderId, { status: "RECEIVED", receivedAt: daysAgo(2), ...patch });

type LineWhere = {
  status: string;
  gtin: { in: string[] };
  receivedAt?: { gte: Date };
  order: { status: { in: string[] }; reference?: { in: string[] } };
};

function fakeDb(seed: { orders?: Order[]; lines?: Line[]; unit?: Partial<Unit> | null; tables?: boolean } = {}) {
  const state = {
    orders: seed.orders ?? [],
    lines: seed.lines ?? [],
    receipts: [] as Receipt[],
    unit: seed.unit === null ? null : { ...UNIT, ...seed.unit },
    tables: seed.tables ?? true,
    /** Pairs whose scan was cancelled at the warehouse (a VOID_SCAN movement). */
    voided: new Set<string>(),
    calls: [] as string[],
    /** Runs right after the open lines are read: another scan taking a line, or counting the same pair, meanwhile. */
    afterCandidates: null as null | (() => void),
    /** Runs right before a reception locks its order: the warehouse cancelling the scan meanwhile. */
    beforeOrderLock: null as null | (() => void),
  };
  let receiptNo = 0;
  const orderOf = (l: Line) => state.orders.find((o) => o.id === l.orderId) as Order;
  const receiptsOf = (lineId: string) => state.receipts.filter((r) => r.lineId === lineId);
  const db = {
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      if (q.sql.includes("to_regclass")) {
        state.calls.push("tables?");
        return [{ ok: state.tables ? "SupplierPurchaseOrderReceipt" : null }];
      }
      if (q.sql.includes('FROM "WarehouseUnit"')) {
        state.calls.push("unit");
        const unitId = String(q.values[q.values.length - 1]);
        return state.unit ? [{ ...state.unit, counted: state.receipts.some((r) => r.warehouseUnitId === unitId), voided: state.voided.has(unitId) }] : [];
      }
      if (q.sql.includes("FOR UPDATE") && q.sql.includes("VOID_SCAN")) {
        // A reception: the order's lock, and the pair's cancelled scan read once the pair's lock is held.
        state.beforeOrderLock?.();
        const [unitId, orderId] = q.values.map(String);
        state.calls.push(`lock ${orderId}`);
        return state.orders.some((o) => o.id === orderId) ? [{ id: orderId, voided: state.voided.has(unitId) }] : [];
      }
      if (q.sql.includes("FOR UPDATE")) {
        state.calls.push(`lock ${String(q.values[0])}`);
        return state.orders.some((o) => o.id === q.values[0]) ? [{ id: q.values[0] }] : [];
      }
      throw new Error(`unexpected query: ${q.sql.slice(0, 80)}`);
    },
    $executeRaw: async (q: { sql: string; values: unknown[] }) => {
      if (q.sql.includes("pg_advisory_xact_lock")) {
        state.calls.push(`pair-lock ${String(q.values[0]).replace(/^supplier-receipt:/, "")}`);
        return 1;
      }
      throw new Error(`unexpected statement: ${q.sql.slice(0, 80)}`);
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    supplierPurchaseOrderLine: {
      findMany: async ({ where }: { where: LineWhere }) => {
        state.calls.push(`candidates ${where.status}`);
        const rows = state.lines
          .filter((l) => {
            const o = orderOf(l);
            return (
              l.status === where.status &&
              l.gtin !== null &&
              where.gtin.in.includes(l.gtin) &&
              where.order.status.in.includes(o.status) &&
              (!where.order.reference || where.order.reference.in.includes(o.reference)) &&
              (!where.receivedAt || (l.receivedAt !== null && l.receivedAt.getTime() >= where.receivedAt.gte.getTime()))
            );
          })
          .map((l) => {
            const o = orderOf(l);
            return {
              id: l.id,
              orderId: l.orderId,
              lineNo: l.lineNo,
              quantity: l.quantity,
              sizeLabel: l.sizeLabel,
              _count: { receipts: receiptsOf(l.id).length },
              order: { reference: o.reference, orderedAt: o.orderedAt, createdAt: o.createdAt, supplier: { name: o.supplierName } },
            };
          });
        if (where.status === "OPEN") state.afterCandidates?.();
        return rows;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Line> }) => Object.assign(state.lines.find((l) => l.id === where.id) as Line, data),
    },
    supplierPurchaseOrder: {
      // The reception: the order and its lines with their pairs counted.
      findUnique: async ({ where }: { where: { id: string } }) => {
        const o = state.orders.find((x) => x.id === where.id);
        if (!o) return null;
        const lines = state.lines
          .filter((l) => l.orderId === o.id)
          .map((l) => ({ id: l.id, lineNo: l.lineNo, status: l.status, quantity: l.quantity, orderBookUnitId: l.orderBookUnitId, _count: { receipts: receiptsOf(l.id).length } }));
        return { id: o.id, reference: o.reference, status: o.status, history: o.history, lines };
      },
      // The undo: the order and the one line of the receipt, with its receipts.
      findUniqueOrThrow: async ({ where, select }: { where: { id: string }; select: { lines: { where: { id: string } } } }) => {
        const o = state.orders.find((x) => x.id === where.id);
        if (!o) throw new Error("No SupplierPurchaseOrder found");
        const lines = state.lines
          .filter((l) => l.orderId === o.id && l.id === select.lines.where.id)
          .map((l) => ({
            id: l.id,
            lineNo: l.lineNo,
            status: l.status,
            quantity: l.quantity,
            receivedAt: l.receivedAt,
            orderBookUnitId: l.orderBookUnitId,
            receipts: receiptsOf(l.id).map((r) => ({ warehouseUnitId: r.warehouseUnitId, receivedAt: r.receivedAt })),
          }));
        return { id: o.id, reference: o.reference, status: o.status, history: o.history, shippedAt: o.shippedAt, paidAt: o.paidAt, lines };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Order> }) => Object.assign(state.orders.find((o) => o.id === where.id) as Order, data),
    },
    supplierPurchaseOrderReceipt: {
      // The unique index on the pair's warehouse id, as Postgres applies it with ON CONFLICT DO NOTHING.
      createMany: async ({ data, skipDuplicates }: { data: Omit<Receipt, "id">[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const r of data) {
          if (state.receipts.some((x) => x.warehouseUnitId === r.warehouseUnitId)) {
            if (!skipDuplicates) throw new Error("Unique constraint failed on the fields: (`warehouseUnitId`)");
            continue;
          }
          receiptNo += 1;
          state.receipts.push({ id: `R${receiptNo}`, ...r });
          count += 1;
        }
        return { count };
      },
      findUnique: async ({ where }: { where: { warehouseUnitId: string } }) => {
        const r = state.receipts.find((x) => x.warehouseUnitId === where.warehouseUnitId);
        return r ? { id: r.id, orderId: r.orderId, lineId: r.lineId, batchRef: r.batchRef } : null;
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const i = state.receipts.findIndex((r) => r.id === where.id);
        if (i < 0) throw new Error("Record to delete does not exist.");
        return state.receipts.splice(i, 1)[0];
      },
    },
  };
  return { db: db as unknown as PrismaClient, state };
}

const receive = (db: PrismaClient, unitId: string, at: Date = NOW) => receiveOnSupplierOrder(db, { unitId, batchId: "B1", actor: "logistics" }, at);
const undo = (db: PrismaClient, unitId: string, at: Date = minutesLater(30)) => undoReceiptOfVoidedUnit(db, { unitId, actor: "logistics" }, at);
const lastEntry = (o: Order) => o.history[o.history.length - 1];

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

  it("reads the batch's supplier whatever its case, accents, spaces or punctuation (typed freely at the warehouse)", () => {
    expect(foldName("  Fournisseur   CHINÉ ! ")).toBe("fournisseur chine");
    expect(foldName("ＣＨＩＮＥ")).toBe("chine");
    expect(foldName("Cœur & Co.")).toBe("coeur co");
    expect(foldName("广州 鞋业")).toBe("广州 鞋业");
    expect(sameSupplier("  FOURNISSEUR chiné ", "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("FournisseurChine", "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("fournisseur-chine", "Fournisseur Chine")).toBe(true);
    expect(sameSupplier("ＣＨＩＮＥ", "Fournisseur Chine")).toBe(true);
    // A name in another script is a name: it is compared, never read as « no supplier named ».
    expect(sameSupplier("广州鞋业", "广州鞋业")).toBe(true);
    expect(sameSupplier("广州鞋业", "Fournisseur Chine")).toBe(false);
    // No list of other names on a supplier: « China » is not « Fournisseur Chine » (the batch form offers the list).
    expect(sameSupplier("China", "Fournisseur Chine")).toBe(false);
    expect(namesSupplier(" - ")).toBe(false);
    expect(namesSupplier("Chine")).toBe(true);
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
  const sizes = [parseSize("EU 42.5")].filter((s) => s !== null);

  it("ranks the order named on the batch first, then the oldest order", () => {
    const lines = [cand("new", "CF-20261205-01", "2026-12-05"), cand("old", "CF-20261201-01", "2026-12-01"), cand("wrong", "CF-20261130-01", "2026-11-30", { sizeLabel: "44" })];
    expect(rankCandidates(lines, { sizes }).map((l) => l.id)).toEqual(["old", "new"]);
    expect(rankCandidates(lines, { sizes, refs: ["CF-20261205-01"] }).map((l) => l.id)).toEqual(["new", "old"]);
    expect(rankCandidates(lines, { sizes, supplierName: "StockX" })).toEqual([]);
  });

  it("puts a line received by hand before another order's open line, the order named on the batch before both", () => {
    const lines = [cand("open-old", "CF-20261201-01", "2026-12-01"), cand("hand", "CF-20261205-01", "2026-12-05", { byHand: true }), cand("named", "CF-20261208-01", "2026-12-08")];
    expect(rankCandidates(lines, { sizes }).map((l) => l.id)).toEqual(["hand", "open-old", "named"]);
    expect(rankCandidates(lines, { sizes, refs: ["CF-20261208-01"] }).map((l) => l.id)).toEqual(["named", "hand", "open-old"]);
  });

  it("keeps only the batch's supplier when it names one, loosely, and only the orders named for « Stock Resell »", () => {
    const lines = [cand("china", "CF-20261201-01", "2026-12-01"), cand("italy", "CF-20261202-01", "2026-12-02", { supplierName: "Fornitore Italia" })];
    expect(rankCandidates(lines, { sizes, supplierName: " fournisseur  CHINÉ" }).map((l) => l.id)).toEqual(["china"]);
    expect(rankCandidates(lines, { sizes, refs: ["CF-20261202-01"], onlyNamed: true }).map((l) => l.id)).toEqual(["italy"]);
    expect(rankCandidates(lines, { sizes, refs: ["CF-20261209-01"], onlyNamed: true })).toEqual([]);
  });

  it("only a line its scans had closed reopens when one of them is cancelled; a line received by hand stays", () => {
    const t1 = new Date("2026-12-10T09:00:00Z");
    const t2 = new Date("2026-12-10T09:05:00Z");
    const receipts = [
      { warehouseUnitId: "U1", receivedAt: t1 },
      { warehouseUnitId: "U2", receivedAt: t2 },
    ];
    // Closed by its second pair: either cancelled scan reopens it.
    expect(lineAfterUndo({ status: "RECEIVED", quantity: 2, receivedAt: t2, receipts }, "U1")).toEqual({ scanned: 1, reopen: true });
    expect(lineAfterUndo({ status: "RECEIVED", quantity: 2, receivedAt: t2, receipts }, "U2")).toEqual({ scanned: 1, reopen: true });
    // Received by hand (its own date): it keeps its word.
    expect(lineAfterUndo({ status: "RECEIVED", quantity: 2, receivedAt: daysAgo(1), receipts }, "U1")).toEqual({ scanned: 1, reopen: false });
    // Still expected: one pair less.
    expect(lineAfterUndo({ status: "OPEN", quantity: 3, receivedAt: null, receipts }, "U2")).toEqual({ scanned: 1, reopen: false });
    // Not one of its pairs: nothing changes.
    expect(lineAfterUndo({ status: "RECEIVED", quantity: 2, receivedAt: t2, receipts }, "U9")).toEqual({ scanned: 2, reopen: false });
  });

  it("a received order goes back to the furthest step its dates prove", () => {
    expect(reopenedStatus({ shippedAt: new Date("2026-12-04T10:00:00Z"), paidAt: new Date("2026-12-02T10:00:00Z") })).toBe("SHIPPED");
    expect(reopenedStatus({ shippedAt: null, paidAt: new Date("2026-12-02T10:00:00Z") })).toBe("PAID");
    expect(reopenedStatus({ shippedAt: null, paidAt: null })).toBe("ORDERED");
  });
});

// ───────────────────────────── Reception ─────────────────────────────

describe("a pair received at the warehouse closes its supplier-order line by itself", () => {
  it("counts the same pair once, however many times its reception runs", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { quantity: 2 })] });
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L1", received: 1, quantity: 2, byHand: false, lineClosed: false, orderClosed: false });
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
    expect(state.calls.some((c) => c.startsWith("lock") || c.startsWith("pair-lock"))).toBe(false);
  });

  it("without an open line, nothing happens", async () => {
    for (const seed of [
      { orders: [order("O1")], lines: [] },
      // Received by the scans, or by hand with all its pairs counted, or by hand too long ago.
      { orders: [order("O1")], lines: [line("L1", "O1", { status: "RECEIVED", receivedAt: daysAgo(BY_HAND_DAYS + 1) })] },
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
      expect(state.calls.some((c) => c.startsWith("candidates"))).toBe(false);
      expect(state.receipts).toEqual([]);
    }
  });

  it("« Stock Resell » counts when its document names the supplier order", async () => {
    const { db } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit: { flow: "OWN_STOCK", sourceDocRef: "CF-20261201-01" } });
    expect(await receive(db, "U1")).toMatchObject({ status: "received", orderId: "O1" });
  });

  it("follows the batch's supplier when it names one, typed loosely", async () => {
    const other = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit: { supplierName: "StockX" } });
    expect(await receive(other.db, "U1")).toEqual({ status: "skipped", reason: "NO_LINE" });
    for (const supplierName of ["chine", "  FOURNISSEUR   chiné ", "FournisseurChine"]) {
      const same = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")], unit: { supplierName } });
      expect(await receive(same.db, "U1")).toMatchObject({ status: "received", orderId: "O1" });
    }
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
      state.receipts.push({ id: "R-OTHER", orderId: "O1", lineId: "L1", warehouseUnitId: "U9", batchId: "B1", batchRef: null, receivedBy: null, receivedAt: NOW });
      Object.assign(state.lines[0], { status: "RECEIVED", receivedAt: NOW });
    };
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L2" });
    expect(state.receipts.map((r) => `${r.warehouseUnitId}:${r.lineId}`)).toEqual(["U9:L1", "U1:L2"]);
  });

  it("a line marked received by hand meanwhile takes the pair it was waiting for", async () => {
    const { db, state } = fakeDb({ orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })], lines: [line("L1", "O1"), line("L2", "O2")] });
    state.afterCandidates = () => {
      Object.assign(state.lines[0], { status: "RECEIVED", receivedAt: minutesLater(-1) });
    };
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L1", byHand: true, lineClosed: false });
    expect(state.lines[1].status).toBe("OPEN");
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

// ───────────────────────────── A pair scanned twice ─────────────────────────────

describe("a pair scanned twice by mistake never closes a second line", () => {
  it("the same pair told again is a no-op: no second line looked for, no lock", async () => {
    const { db, state } = fakeDb({ orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })], lines: [line("L1", "O1"), line("L2", "O2")] });
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L1" });
    state.calls = [];
    expect(await receive(db, "U1", minutesLater(1))).toEqual({ status: "already" });
    expect(state.calls).toEqual(["unit"]);
    expect(state.receipts).toHaveLength(1);
    expect(state.lines.map((l) => l.status)).toEqual(["RECEIVED", "OPEN"]);
    expect(state.orders[1].history).toEqual([]);
  });

  it("the same pair counted meanwhile by a concurrent call is not counted again (unique on the pair)", async () => {
    const { db, state } = fakeDb({ orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })], lines: [line("L1", "O1"), line("L2", "O2")] });
    state.afterCandidates = () => {
      state.receipts.push({ id: "R-OTHER", orderId: "O2", lineId: "L2", warehouseUnitId: "U1", batchId: "B1", batchRef: null, receivedBy: null, receivedAt: NOW });
    };
    expect(await receive(db, "U1")).toEqual({ status: "already" });
    expect(state.receipts.map((r) => r.id)).toEqual(["R-OTHER"]);
    expect(state.lines[0].status).toBe("OPEN");
  });

  it("a « Fournisseur » batch naming its order fills it first, then the oldest order of its supplier", async () => {
    const { db, state } = fakeDb({
      orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })],
      lines: [line("L1", "O1"), line("L2", "O2")],
      unit: { supplierName: "Fournisseur Chine", sourceDocRef: "CF-20261202-01" },
    });
    expect(await receive(db, "U1")).toMatchObject({ orderId: "O2", lineId: "L2" });
    expect(await receive(db, "U2", minutesLater(1))).toMatchObject({ orderId: "O1", lineId: "L1" });
    expect(state.receipts.map((r) => `${r.warehouseUnitId}:${r.lineId}`)).toEqual(["U1:L2", "U2:L1"]);
  });

  it("« Stock Resell » naming an order never closes the line of another order", async () => {
    const { db, state } = fakeDb({
      orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })],
      lines: [line("L1", "O1"), line("L2", "O2")],
      unit: { flow: "OWN_STOCK", sourceDocRef: "CF-20261202-01" },
    });
    expect(await receive(db, "U1")).toMatchObject({ orderId: "O2", lineId: "L2" });
    // The second scan of the same box finds nothing left on the order named: the other order's line stays expected.
    expect(await receive(db, "U2", minutesLater(1))).toEqual({ status: "skipped", reason: "NO_LINE" });
    expect(state.lines.map((l) => l.status)).toEqual(["OPEN", "RECEIVED"]);
  });

  it("a pair whose scan was cancelled is never counted", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    state.voided.add("U1");
    expect(await receive(db, "U1")).toEqual({ status: "skipped", reason: "VOIDED" });
    expect(state.calls.some((c) => c.startsWith("candidates"))).toBe(false);
    expect(state.receipts).toEqual([]);
  });

  it("a scan cancelled while its reception was being counted is not counted (the pair's lock, then a fresh look)", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    state.beforeOrderLock = () => state.voided.add("U1");
    expect(await receive(db, "U1")).toEqual({ status: "skipped", reason: "VOIDED" });
    expect(state.receipts).toEqual([]);
    expect(state.lines[0].status).toBe("OPEN");
    expect(state.orders[0].history).toEqual([]);
    // The pair's lock comes first, then the order's: the same order as the undo, never the other way round.
    expect(state.calls.filter((c) => c.includes("lock"))).toEqual(["pair-lock U1", "lock O1"]);
  });
});

// ───────────────────────────── « Marquer reçu (secours) » then the scans ─────────────────────────────

describe("« Marquer reçu (secours) », then the same pairs scanned", () => {
  it("the pair goes to the line received by hand, not to another order's open line", async () => {
    const { db, state } = fakeDb({
      orders: [order("O1", { orderedAt: new Date("2026-12-05T10:00:00Z") }), order("O2")],
      lines: [handLine("L1", "O1"), line("L2", "O2")],
    });
    expect(await receive(db, "U1")).toEqual({
      status: "received",
      orderId: "O1",
      reference: "CF-20261201-01",
      lineId: "L1",
      lineNo: 1,
      received: 1,
      quantity: 1,
      byHand: true,
      lineClosed: false,
      orderClosed: false,
    });
    expect(state.lines.map((l) => l.status)).toEqual(["RECEIVED", "OPEN"]);
    // The line keeps the date the person gave it; the order does not move.
    expect(state.lines[0].receivedAt).toEqual(daysAgo(2));
    expect(state.orders[0].status).toBe("SHIPPED");
    expect(state.orders[0].history).toEqual([
      expect.objectContaining({ action: "RECEIVE_AUTO", from: "SHIPPED", to: "SHIPPED", note: "Ligne 1 : paire scannée, rattachée à la ligne reçue à la main (1/1 scannée), lot REC-AUB-20261210-001." }),
    ]);
    expect(state.orders[1].history).toEqual([]);
    // The order book heard the hand already.
    expect(book.sync).not.toHaveBeenCalled();
  });

  it("an order received by hand as a whole takes its pairs too, up to each line's quantity; the next pair closes the open line", async () => {
    const { db, state } = fakeDb({
      orders: [order("O1", { status: "RECEIVED", receivedAt: daysAgo(2), orderedAt: new Date("2026-12-05T10:00:00Z") }), order("O2")],
      lines: [handLine("L1", "O1", { quantity: 2 }), line("L2", "O2")],
    });
    expect(await receive(db, "U1")).toMatchObject({ lineId: "L1", byHand: true, received: 1, quantity: 2 });
    expect(await receive(db, "U2", minutesLater(1))).toMatchObject({ lineId: "L1", byHand: true, received: 2, quantity: 2 });
    expect(await receive(db, "U3", minutesLater(2))).toMatchObject({ lineId: "L2", byHand: false, lineClosed: true, orderClosed: true });
    expect(state.orders.map((o) => o.status)).toEqual(["RECEIVED", "RECEIVED"]);
    expect(state.orders[0].history.map((e) => e.note)).toEqual([
      "Ligne 1 : paire scannée, rattachée à la ligne reçue à la main (1/2 scannée), lot REC-AUB-20261210-001.",
      "Ligne 1 : paire scannée, rattachée à la ligne reçue à la main (2/2 scannées), lot REC-AUB-20261210-001.",
    ]);
  });

  it(`a line received by hand more than ${BY_HAND_DAYS} days ago claims no later scan`, async () => {
    const { db, state } = fakeDb({
      orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })],
      lines: [handLine("L1", "O1", { receivedAt: daysAgo(BY_HAND_DAYS + 1) }), line("L2", "O2")],
    });
    expect(await receive(db, "U1")).toMatchObject({ lineId: "L2", byHand: false, lineClosed: true });
    expect(state.receipts.map((r) => r.lineId)).toEqual(["L2"]);
  });

  it("the order named on the batch still comes first", async () => {
    const { db } = fakeDb({
      orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })],
      lines: [handLine("L1", "O1"), line("L2", "O2")],
      unit: { sourceDocRef: "CF-20261202-01" },
    });
    expect(await receive(db, "U1")).toMatchObject({ lineId: "L2", byHand: false });
  });
});

// ───────────────────────────── A scan cancelled at the warehouse ─────────────────────────────

describe("a scan cancelled at the warehouse takes its pair off the supplier order", () => {
  it("an open line counts one pair less, and nothing else changes", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { quantity: 2 })] });
    await receive(db, "U1");
    state.voided.add("U1");
    expect(await undo(db, "U1")).toEqual({
      status: "undone",
      orderId: "O1",
      reference: "CF-20261201-01",
      lineId: "L1",
      lineNo: 1,
      scanned: 0,
      quantity: 2,
      lineReopened: false,
      orderReopened: false,
    });
    expect(state.receipts).toEqual([]);
    expect(state.lines[0]).toMatchObject({ status: "OPEN", receivedAt: null });
    expect(state.orders[0].status).toBe("SHIPPED");
    expect(lastEntry(state.orders[0])).toEqual(
      expect.objectContaining({ action: "RECEIVE_UNDONE", by: "logistics", from: "SHIPPED", to: "SHIPPED", note: "Ligne 1 : réception annulée (scan annulé), lot REC-AUB-20261210-001 : 0/2 reçue." })
    );
  });

  it("the line and the order this pair had closed are expected again, until the next pair closes them", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    expect(await receive(db, "U1")).toMatchObject({ lineClosed: true, orderClosed: true });
    state.voided.add("U1");
    expect(await undo(db, "U1")).toMatchObject({ status: "undone", scanned: 0, quantity: 1, lineReopened: true, orderReopened: true });
    expect(state.lines[0]).toMatchObject({ status: "OPEN", receivedAt: null });
    expect(state.orders[0]).toMatchObject({ status: "SHIPPED", receivedAt: null });
    expect(lastEntry(state.orders[0])).toEqual(
      expect.objectContaining({
        action: "RECEIVE_UNDONE",
        from: "RECEIVED",
        to: "SHIPPED",
        note: "Ligne 1 : réception annulée (scan annulé), lot REC-AUB-20261210-001 : 0/1 reçue, ligne de nouveau attendue, commande de nouveau « Expédiée ».",
      })
    );
    expect(await receive(db, "U2", minutesLater(60))).toMatchObject({ status: "received", lineId: "L1", lineClosed: true, orderClosed: true });
    expect(state.orders[0]).toMatchObject({ status: "RECEIVED", receivedAt: minutesLater(60) });
  });

  it("an order received before it was marked shipped goes back to its own step", async () => {
    for (const [patch, step] of [
      [{ status: "PAID", shippedAt: null }, "PAID"],
      [{ status: "ORDERED", shippedAt: null, paidAt: null }, "ORDERED"],
    ] as const) {
      const { db, state } = fakeDb({ orders: [order("O1", patch)], lines: [line("L1", "O1")] });
      await receive(db, "U1");
      expect(state.orders[0].status).toBe("RECEIVED");
      expect(await undo(db, "U1")).toMatchObject({ orderReopened: true });
      expect(state.orders[0].status).toBe(step);
    }
  });

  it("a line of two closed by its second pair reopens whichever of its scans is cancelled", async () => {
    for (const cancelled of ["U1", "U2"]) {
      const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { quantity: 2 })] });
      await receive(db, "U1");
      await receive(db, "U2", minutesLater(5));
      expect(state.lines[0].status).toBe("RECEIVED");
      expect(await undo(db, cancelled)).toMatchObject({ scanned: 1, quantity: 2, lineReopened: true, orderReopened: true });
      expect(state.lines[0].status).toBe("OPEN");
      expect(state.receipts.map((r) => r.warehouseUnitId)).toEqual([cancelled === "U1" ? "U2" : "U1"]);
    }
  });

  it("a box scanned twice closed another customer's line: cancelling the duplicate opens it again", async () => {
    // Two customers wait for the same Dunk; the duplicate scan of the first pair went to the second customer's line.
    const { db, state } = fakeDb({
      orders: [order("O1"), order("O2", { orderedAt: new Date("2026-12-05T10:00:00Z") })],
      lines: [line("L1", "O1", { orderBookUnitId: "OB-1" }), line("L2", "O2", { orderBookUnitId: "OB-2" })],
    });
    await receive(db, "U1");
    expect(await receive(db, "U2", minutesLater(1))).toMatchObject({ lineId: "L2", orderClosed: true });
    state.voided.add("U2");
    expect(await undo(db, "U2")).toMatchObject({ lineId: "L2", lineReopened: true, orderReopened: true });
    expect(state.lines.map((l) => l.status)).toEqual(["RECEIVED", "OPEN"]);
    expect(state.orders.map((o) => o.status)).toEqual(["RECEIVED", "SHIPPED"]);
    expect(state.receipts.map((r) => r.warehouseUnitId)).toEqual(["U1"]);
    // The order book only moves forward: the history says what a person must correct there.
    expect(String(lastEntry(state.orders[1]).note)).toContain("La paire de la commande client reste « arrivée » dans le carnet");
    // The cancelled pair told again is never counted again.
    expect(await receive(db, "U2", minutesLater(40))).toEqual({ status: "skipped", reason: "VOIDED" });
    expect(state.lines[1].status).toBe("OPEN");
  });

  it("a line received by hand stays received", async () => {
    const { db, state } = fakeDb({ orders: [order("O1", { status: "RECEIVED", receivedAt: daysAgo(2) })], lines: [handLine("L1", "O1")] });
    expect(await receive(db, "U1")).toMatchObject({ status: "received", lineId: "L1", byHand: true });
    expect(await undo(db, "U1")).toMatchObject({ status: "undone", scanned: 0, lineReopened: false, orderReopened: false });
    expect(state.receipts).toEqual([]);
    expect(state.lines[0]).toMatchObject({ status: "RECEIVED", receivedAt: daysAgo(2) });
    expect(state.orders[0]).toMatchObject({ status: "RECEIVED", receivedAt: daysAgo(2) });
    expect(lastEntry(state.orders[0])).toEqual(
      expect.objectContaining({
        action: "RECEIVE_UNDONE",
        from: "RECEIVED",
        to: "RECEIVED",
        note: "Ligne 1 : réception annulée (scan annulé), lot REC-AUB-20261210-001 ; la ligne reste reçue (marquée à la main).",
      })
    );
  });

  it("is keyed by the pair: a second time, or a pair never counted, writes nothing", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1", { quantity: 2 })] });
    await receive(db, "U1");
    await undo(db, "U1");
    const steps = state.orders[0].history.length;
    state.calls = [];
    expect(await undo(db, "U1")).toEqual({ status: "none" });
    expect(await undo(db, "U-NEVER")).toEqual({ status: "none" });
    expect(state.orders[0].history).toHaveLength(steps);
    // Each look waits for a reception of the same pair still being written (its lock), and locks no order.
    expect(state.calls).toEqual(["pair-lock U1", "pair-lock U-NEVER"]);
  });

  it("does nothing before the migration ran", async () => {
    const { db, state } = fakeDb({ tables: false });
    expect(await undo(db, "U1")).toEqual({ status: "skipped", reason: "NO_TABLES" });
    expect(state.calls).toEqual(["tables?"]);
  });

  it("never throws into the warehouse: a failure is one log line", async () => {
    const { db } = fakeDb();
    (db as unknown as { $executeRaw: () => Promise<never> }).$executeRaw = async () => {
      throw new Error("\nInvalid `prisma.$executeRaw()` invocation:\n\n\nTimed out fetching a new connection from the connection pool");
    };
    const outcome = await undoSupplierReceiptOfVoidedUnit(db, { unitId: "U1", actor: "logistics" }, { now: NOW });
    expect(outcome).toEqual({ status: "error", message: "Timed out fetching a new connection from the connection pool" });
    expect(logged).toHaveBeenCalledTimes(1);
    const text = String(logged.mock.calls[0][0]);
    expect(text).not.toContain("\n");
    expect(text).toContain("U1");
  });

  it("stops waiting after its time; the undo finishes on its own", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    await receive(db, "U1");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exec = db.$executeRaw.bind(db) as unknown as (q: unknown) => Promise<unknown>;
    (db as unknown as { $executeRaw: (q: unknown) => Promise<unknown> }).$executeRaw = async (q) => {
      await gate;
      return exec(q);
    };
    expect(await undoSupplierReceiptOfVoidedUnit(db, { unitId: "U1" }, { now: NOW, waitMs: 5 })).toEqual({ status: "pending" });
    expect(state.receipts).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(state.receipts).toHaveLength(0));
    expect(state.lines[0].status).toBe("OPEN");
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

describe("plugged into the warehouse (lib/warehouse/receiveHook.ts)", () => {
  // What app/api/warehouse/[...path]/route.ts does once, at load.
  beforeEach(() => {
    setReceivedUnitListener((db, facts) => closeSupplierLineFromReceivedUnit(db, facts));
    setVoidedUnitListener((db, facts) => undoSupplierReceiptOfVoidedUnit(db, facts));
  });
  afterEach(() => {
    setReceivedUnitListener(null);
    setVoidedUnitListener(null);
  });

  it("the warehouse API route plugs the supplier orders in, for the reception and for a cancelled scan", () => {
    const route = readFileSync(path.resolve(__dirname, "../../../app/api/warehouse/[...path]/route.ts"), "utf8");
    expect(route).toMatch(/setReceivedUnitListener\([^;]*closeSupplierLineFromReceivedUnit/);
    expect(route).toMatch(/setVoidedUnitListener\([^;]*undoSupplierReceiptOfVoidedUnit/);
  });

  it("receiveUnit returns the reception even when the supplier side fails", async () => {
    const { db } = fakeDb();
    (db as unknown as { $queryRaw: () => Promise<never> }).$queryRaw = async () => {
      throw new Error("boom");
    };
    const result = await receiveUnit(db, { opKey: "rcv-12345678", batchId: "B1", itemId: "I1" }, CTX);
    expect(result).toBe(reception.result);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toContain("U-WIRED");
  });

  it("receiveUnit answers a replayed reception stored without its pair, and tells nobody", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    const stored = { opKey: "rcv-12345678", replayed: true };
    vi.mocked(runOperation).mockResolvedValueOnce(stored as never);
    await expect(receiveUnit(db, { opKey: "rcv-12345678", batchId: "B1", itemId: "I1" }, CTX)).resolves.toBe(stored);
    expect(state.calls).toEqual([]);
    expect(state.receipts).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("receiveUnit hands the received pair to the supplier side", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    await receiveUnit(db, { opKey: "rcv-12345678", batchId: "B1", itemId: "I1" }, CTX);
    expect(state.receipts).toEqual([expect.objectContaining({ warehouseUnitId: "U-WIRED", lineId: "L1", batchId: "B1", receivedBy: "logistics" })]);
    expect(logged).not.toHaveBeenCalled();
  });

  const PAIR = "7d1f0c3e-2b4a-4c5d-8e6f-0a1b2c3d4e5f";
  const cancelled = { unit: { id: PAIR }, alreadyVoided: false, opKey: "void-12345678", replayed: false };

  it("voidReceivedScan takes the cancelled pair off its supplier order, and returns the cancellation", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    await receive(db, PAIR);
    expect(state.orders[0].status).toBe("RECEIVED");
    vi.mocked(runOperation).mockResolvedValueOnce(cancelled as never);
    // The pair as the client sent it (upper case): the warehouse reads it in lower case, so does the supplier side.
    await expect(voidReceivedScan(db, { opKey: "void-12345678", unitId: PAIR.toUpperCase() }, CTX)).resolves.toBe(cancelled);
    expect(state.receipts).toEqual([]);
    expect(state.lines[0].status).toBe("OPEN");
    expect(state.orders[0].status).toBe("SHIPPED");
    expect(lastEntry(state.orders[0])).toEqual(expect.objectContaining({ action: "RECEIVE_UNDONE", by: "logistics" }));
    expect(logged).not.toHaveBeenCalled();
    // Replayed (same action key): told again, nothing twice.
    vi.mocked(runOperation).mockResolvedValueOnce({ ...cancelled, replayed: true } as never);
    await voidReceivedScan(db, { opKey: "void-12345678", unitId: PAIR }, CTX);
    expect(state.orders[0].history.filter((e) => e.action === "RECEIVE_UNDONE")).toHaveLength(1);
  });

  it("voidReceivedScan returns the cancellation even when the supplier side fails", async () => {
    const { db } = fakeDb();
    (db as unknown as { $queryRaw: () => Promise<never> }).$queryRaw = async () => {
      throw new Error("boom");
    };
    vi.mocked(runOperation).mockResolvedValueOnce(cancelled as never);
    await expect(voidReceivedScan(db, { opKey: "void-12345678", unitId: PAIR }, CTX)).resolves.toBe(cancelled);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toContain(PAIR);
  });

  it("a cancellation the warehouse refuses tells nobody", async () => {
    const { db, state } = fakeDb({ orders: [order("O1")], lines: [line("L1", "O1")] });
    await receive(db, PAIR);
    state.calls = [];
    vi.mocked(runOperation).mockRejectedValueOnce(new Error("Lot déjà clos : le scan ne s'annule plus."));
    await expect(voidReceivedScan(db, { opKey: "void-12345678", unitId: PAIR }, CTX)).rejects.toThrow(/Lot déjà clos/);
    expect(state.calls).toEqual([]);
    expect(state.receipts).toHaveLength(1);
  });
});
