import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { bookTablesExist, listOpenUnits } from "@/lib/orderbook/book";
import type { UnitState } from "@/lib/orderbook/types";
import type { LeftPair, LineFate, SaleLineInput, SaleLineSource } from "@/lib/warehouse/saleLines";

/**
 * The channel side of the sales link, read from the order book: tells the warehouse module which order lines
 * ship from our own stock and what became of a line that left that list.
 *
 * Read-only: nothing here writes to an order, a channel or the warehouse. A line with no sure answer gets
 * none (the warehouse then keeps it open): better a line that stays on the board than a pair taken out of
 * the stock on a guess.
 */

/** Units served from our own stock: the lines the warehouse module must know. */
const FROM_STOCK: UnitState[] = ["IN_STOCK", "PICKED", "PACKED"];
/** The parcel left: the channel was told, or the carrier has it. A label alone is a parcel being prepared. */
const LEFT = new Set<UnitState>(["HANDED_OVER", "CONFIRMED", "DELIVERED"]);

/** Pure: what became of a line, from the states of its units. */
export function fateFromStates(states: UnitState[]): { fate: "SHIPPED" | "CANCELLED"; note: string } | null {
  if (!states.length) return null;
  if (states.every((s) => s === "CANCELLED")) return { fate: "CANCELLED", note: "Commande annulée" };
  if (states.every((s) => s === "CANCELLED" || LEFT.has(s))) return { fate: "SHIPPED", note: "Expédition confirmée au canal" };
  return null;
}

const MAX_FATES_PER_PASS = 200;

export const channelSaleLineSource: SaleLineSource = {
  async listOpen() {
    if (!(await bookTablesExist(prisma))) return [];
    const lines = new Map<string, SaleLineInput>();
    const served = await listOpenUnits(prisma, { states: FROM_STOCK });
    for (const u of served) {
      const key = `${u.channel}:${u.lineRef}`;
      const line = lines.get(key);
      if (line) {
        line.openQuantity += 1;
        continue;
      }
      lines.set(key, {
        channel: u.channel,
        orderRef: u.orderRef,
        orderKey: u.orderKey,
        lineRef: u.lineRef,
        gtin: u.gtin,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        customerName: u.customerName,
        express: u.express,
        orderDate: u.orderedAt.toISOString(),
        openQuantity: 1,
      });
    }
    // The channel links one pair per line to our stock: the second piece of the same line stayed « commandée », was
    // never reserved and could be sold again elsewhere (2026-12-30, #8371 and 219459306, two pieces each).
    if (lines.size) {
      const others = await prisma.orderBookUnit.findMany({ where: { state: "ORDERED", lineRef: { in: [...new Set(served.map((u) => u.lineRef))] } }, select: { channel: true, lineRef: true } });
      for (const u of others) {
        const line = lines.get(`${u.channel}:${u.lineRef}`);
        if (line) line.openQuantity += 1;
      }
    }
    return [...lines.values()];
  },
  async resolveFates(lines) {
    if (!lines.length || !(await bookTablesExist(prisma))) return [];
    const batch = lines.slice(0, MAX_FATES_PER_PASS);
    const units = await prisma.orderBookUnit.findMany({
      where: { OR: batch.map((l) => ({ channel: l.channel, lineRef: l.lineRef })) },
      select: { channel: true, lineRef: true, state: true },
    });
    const states = new Map<string, UnitState[]>();
    for (const u of units) {
      const key = `${u.channel}:${u.lineRef}`;
      states.set(key, [...(states.get(key) ?? []), u.state as UnitState]);
    }
    const out: LineFate[] = [];
    for (const l of batch) {
      const fate = fateFromStates(states.get(`${l.channel}:${l.lineRef}`) ?? []);
      if (fate) out.push({ channel: l.channel, lineRef: l.lineRef, ...fate });
    }
    return out;
  },
  async goneUnits(lines) {
    if (!lines.length || !(await bookTablesExist(prisma))) return [];
    const units = await prisma.orderBookUnit.findMany({
      where: { OR: lines.slice(0, 500).map((l) => ({ channel: l.channel, lineRef: l.lineRef })) },
      select: { channel: true, lineRef: true, state: true },
    });
    // A line the book does not know is left out: without a count, nothing is held back.
    const gone = new Map<string, { channel: string; lineRef: string; gone: number }>();
    for (const u of units) {
      const key = `${u.channel}:${u.lineRef}`;
      const row = gone.get(key) ?? { channel: u.channel, lineRef: u.lineRef, gone: 0 };
      if (LEFT.has(u.state as UnitState)) row.gone += 1;
      gone.set(key, row);
    }
    return [...gone.values()];
  },
  async leftPairs() {
    if (!(await bookTablesExist(prisma))) return [];
    return prisma.$queryRaw<LeftPair[]>(Prisma.sql`
      SELECT * FROM (
        SELECT DISTINCT ON (a."id") a."id" AS "allocationId", a."channel", a."lineRef", e."closedAt",
               (SELECT COUNT(*)::int FROM "OrderBookUnit" u WHERE u."channel" = a."channel" AND u."lineRef" = a."lineRef" AND u."state" IN (${Prisma.join([...LEFT])})) AS "gone"
        FROM "WarehouseSaleAllocation" a
        JOIN "PackingCartonEntry" e ON e."unitId" = a."unitId"::text AND e."channel" = a."channel" AND e."lineRef" = a."lineRef"
        WHERE a."status" = 'ACTIVE' AND e."closeReason" = 'SHIPPED' AND e."closedAt" >= a."createdAt"
        ORDER BY a."id", e."closedAt" DESC
      ) x WHERE x."gone" > 0 ORDER BY x."closedAt"`);
  },
};
