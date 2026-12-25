import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { WarehouseDb } from "./db";
import { isWarehouseError } from "./errors";
import { getSaleBoard } from "./saleLines";
import { bestSaleCandidate, listSaleCandidates, releaseReservation, reserveUnitForLine } from "./sales";
import { SYSTEM_ACTOR } from "./types";

/**
 * Rule of 2026-12-25 (Théo): a sale belongs to its seller the moment the order arrives, not when the parcel is packed.
 *
 * Every open order line served from the stock gets its pair reserved at once, chosen by the base rules: the cheapest
 * sellable pair (own or depositor), on a tie our own pair, then the earliest received (bestSaleCandidate, the same
 * choice the packing desk enforces and the Galaxus price file publishes). The depositor sees the sale right away and
 * the price paid to him is frozen with the reservation.
 *
 * At packing the operator takes that pair, or one nobody can tell apart (same article, same owner, same price):
 * reserveForShipping already refuses any other.
 *
 * An order cancelled before anyone handled the pair gives it back by itself, but only a reservation made here
 * (terms.auto) that nobody touched since: a pair a person scanned for the parcel is put back by a person, as before.
 */

const AUTO_PREFIX = "auto-reserve:";
/** Action key of one automatic reservation. Line refs may hold characters an action key refuses (gid://…/LineItem/…). */
const reserveKey = (channel: string, lineRef: string, unitId: string) =>
  `${AUTO_PREFIX}${channel.replace(/[^A-Za-z0-9_]/g, "").slice(0, 30)}:${createHash("sha256").update(`${lineRef}\u0000${unitId}`).digest("hex").slice(0, 40)}`;

export type AutoReserveResult = {
  reserved: number;
  released: number;
  problems: { channel: string; orderRef: string; lineRef: string; message: string }[];
};

/**
 * `seenSince`: only lines the channels still listed at or after this time (the sync just before). A line kept open
 * only because its fate is unknown never takes a pair by itself.
 */
export async function autoReserveOpenLines(db: WarehouseDb, opts: { seenSince: Date }): Promise<AutoReserveResult> {
  const out: AutoReserveResult = { reserved: 0, released: 0, problems: [] };
  const board = await getSaleBoard(db);
  if (!board.enabled) return out;

  const taken = new Set<string>();
  for (const line of board.toPrepare) {
    if (line.missing <= 0 || !line.gtin || Date.parse(line.lastSeenAt) < opts.seenSince.getTime()) continue;
    try {
      // Strict: our own pairs are ranked on the catalogue price, never on a guess when it cannot be read.
      const candidates = await listSaleCandidates(db, [line.gtin], { allowStorageOnly: true, strictCatalog: true });
      for (let i = 0; i < line.missing; i += 1) {
        const best = bestSaleCandidate(line.gtin, candidates.filter((c) => !taken.has(c.unitId)));
        if (!best) break;
        taken.add(best.unitId);
        const r = await reserveUnitForLine(
          db,
          {
            // One key per line and pair: a pair a person released from this line is never forced back on it (replay).
            opKey: reserveKey(line.channel, line.lineRef, best.unitId),
            unitId: best.unitId,
            channel: line.channel,
            orderRef: line.orderRef,
            lineRef: line.lineRef,
            allowStorageOnly: true,
            terms: { orderDate: line.orderDate, auto: true },
            catalogPriceChf: best.catalogPriceChf ?? null,
          },
          SYSTEM_ACTOR
        );
        if (!r.replayed) out.reserved += 1;
      }
    } catch (err) {
      // One line that cannot be served never stops the others; it stays « à prendre » on the board for a person.
      out.problems.push({ channel: line.channel, orderRef: line.orderRef, lineRef: line.lineRef, message: err instanceof Error ? err.message : String(err) });
    }
  }

  for (const line of board.toPutBack) {
    for (const a of line.reserved) {
      if ((a.terms as { auto?: unknown } | null)?.auto !== true) continue;
      if (await touchedSince(db, a.id, a.unitId, a.createdAt)) continue;
      try {
        await releaseReservation(db, { opKey: `${AUTO_PREFIX}release:${a.id}`, allocationId: a.id, reason: `Commande ${line.orderRef} annulée avant préparation` }, SYSTEM_ACTOR);
        out.released += 1;
      } catch (err) {
        if (!isWarehouseError(err)) throw err;
        out.problems.push({ channel: line.channel, orderRef: line.orderRef, lineRef: line.lineRef, message: err.message });
      }
    }
  }
  return out;
}

/** A person handled the pair since it was reserved here: scanned it for the parcel, or moved it. */
async function touchedSince(db: WarehouseDb, allocationId: string, unitId: string, since: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT (
      (SELECT count(*) FROM "WarehouseOperation" o
        WHERE o."kind" LIKE 'SALE_%' AND o."result"->>'allocationId' = ${allocationId} AND o."opKey" NOT LIKE ${`${AUTO_PREFIX}%`})
      + (SELECT count(*) FROM "WarehouseMovement" m
        WHERE m."unitId" = ${unitId} AND m."createdAt" > ${new Date(since)}
          AND m."type" NOT IN ('ALLOCATE', 'LABEL_PRINT', 'LABEL_REPRINT', 'LABEL_VERIFIED'))
    )::int AS n`);
  return (rows[0]?.n ?? 0) > 0;
}
