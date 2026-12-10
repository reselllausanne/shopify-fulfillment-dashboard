import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { cancelLine, receiveLines } from "../orders";
import { SupplierOrderError } from "../status";

/**
 * The manual actions once part of a line was scanned at the warehouse reception: « Marquer reçu (secours) » never
 * says fewer pairs than were scanned, and cancelling the rest of a line keeps the scanned pairs received.
 */

const NOW = new Date("2026-12-10T15:00:00Z");
const SCANNED_AT = new Date("2026-12-10T09:30:00Z");

type Line = {
  id: string;
  orderId: string;
  lineNo: number;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  imageUrl: string | null;
  quantity: number;
  unitPrice: number | null;
  orderBookUnitId: string | null;
  status: string;
  receivedAt: Date | null;
  cancelledAt: Date | null;
  note: string | null;
  receipts: { receivedAt: Date; batchRef: string | null }[];
};

function fakeDb(lines: Line[]) {
  const order = { id: "O1", reference: "CF-20261201-01", status: "SHIPPED", paidAt: null, receivedAt: null as Date | null, history: [] as unknown[], supplier: { id: "S1", name: "Fournisseur Chine" } };
  const state = { order, lines, created: [] as Partial<Line>[] };
  const tx = {
    $queryRaw: async () => [{ id: order.id }],
    supplierPurchaseOrder: {
      findUniqueOrThrow: async () => ({ ...order, lines: state.lines.map((l) => ({ ...l })) }),
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(order, data),
    },
    supplierPurchaseOrderLine: {
      update: async ({ where, data }: { where: { id: string }; data: Partial<Line> }) => Object.assign(state.lines.find((l) => l.id === where.id) as Line, data),
      updateMany: async ({ where, data }: { where: { id: { in: string[] } }; data: Partial<Line> }) => {
        for (const l of state.lines) if (where.id.in.includes(l.id)) Object.assign(l, data);
        return { count: where.id.in.length };
      },
      create: async ({ data }: { data: Partial<Line> }) => {
        state.created.push(data);
        state.lines.push({ ...(data as Line), id: `new-${state.created.length}`, receipts: [] });
        return data;
      },
      findMany: async () => state.lines.map((l) => ({ status: l.status })),
    },
  };
  const db = { $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) };
  return { db: db as unknown as PrismaClient, state };
}

const line = (patch: Partial<Line> = {}): Line => ({
  id: "L1",
  orderId: "O1",
  lineNo: 1,
  productName: "Nike Dunk Low Panda",
  sizeLabel: "42.5",
  gtin: "195866123456",
  sku: "DD1391-100",
  imageUrl: null,
  quantity: 3,
  unitPrice: 45,
  orderBookUnitId: null,
  status: "OPEN",
  receivedAt: null,
  cancelledAt: null,
  note: null,
  receipts: [],
  ...patch,
});

const scanned = (n: number) => Array.from({ length: n }, () => ({ receivedAt: SCANNED_AT, batchRef: "REC-AUB-20261210-001" }));

describe("cancelling a line part of which was scanned", () => {
  it("keeps the scanned pairs received and cancels only the rest, on a line of its own", async () => {
    const { db, state } = fakeDb([line({ receipts: scanned(1) })]);
    expect(await cancelLine(db, "O1", "L1", "Taille en rupture", "admin", NOW)).toEqual({ status: "RECEIVED", settled: true });
    expect(state.lines[0]).toMatchObject({ quantity: 1, status: "RECEIVED", receivedAt: SCANNED_AT });
    expect(state.created).toEqual([
      expect.objectContaining({ lineNo: 2, quantity: 2, status: "CANCELLED", cancelledAt: NOW, gtin: "195866123456", unitPrice: 45, note: "Annulée : Taille en rupture" }),
    ]);
    expect(state.order).toMatchObject({ status: "RECEIVED", receivedAt: NOW });
    expect(state.order.history).toEqual([expect.objectContaining({ action: "CANCEL_LINE", note: "Ligne 1 : 1 reçue(s) au scan, 2 annulée(s) : Taille en rupture." })]);
  });

  it("cancels the whole line when nothing of it was scanned", async () => {
    const { db, state } = fakeDb([line()]);
    expect(await cancelLine(db, "O1", "L1", null, "admin", NOW)).toEqual({ status: "CANCELLED", settled: true });
    expect(state.lines[0]).toMatchObject({ quantity: 3, status: "CANCELLED", cancelledAt: NOW });
    expect(state.created).toEqual([]);
  });
});

describe("« Marquer reçu (secours) » after scans", () => {
  it("never says fewer pairs than were scanned", async () => {
    const { db, state } = fakeDb([line({ receipts: scanned(2) })]);
    await expect(receiveLines(db, "O1", { lineIds: ["L1"], quantity: 1 }, "admin", NOW)).rejects.toThrow(SupplierOrderError);
    await expect(receiveLines(db, "O1", { lineIds: ["L1"], quantity: 1 }, "admin", NOW)).rejects.toThrow(/au moins 2/);
    expect(state.lines[0].status).toBe("OPEN");
  });

  it("receives the pairs here in all and keeps the rest expected", async () => {
    const { db, state } = fakeDb([line({ receipts: scanned(2) })]);
    expect(await receiveLines(db, "O1", { lineIds: ["L1"], quantity: 2 }, "admin", NOW)).toEqual({ pairs: 2, status: "SHIPPED", settled: false });
    expect(state.lines[0]).toMatchObject({ quantity: 2, status: "RECEIVED" });
    expect(state.created).toEqual([expect.objectContaining({ lineNo: 2, quantity: 1, status: "OPEN" })]);
  });
});
