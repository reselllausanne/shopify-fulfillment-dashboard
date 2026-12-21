import { prisma } from "@/app/lib/prisma";

/**
 * The warehouse in four numbers for the owner's home: pairs on the shelf (ours / depositors'), how many of them
 * Galaxus really sells (WarehouseGalaxusStatus, written by the catalogue pass), and what left the shelf lately.
 * Counts only, indexed tables, every read soft: a missing table gives null, never an error page.
 */

export type GalaxusStateCount = { state: string; barcodes: number; pairs: number };

export type StockOverview = {
  at: string;
  present: { own: number; partner: number };
  /** null: the catalogue table is absent or never filled (the pass did not run yet). */
  galaxus: { states: GalaxusStateCount[]; checkedAt: string | null; topReason: string | null } | null;
  sold: { own7: number; own30: number; partner7: number; partner30: number; ownRevenue30Chf: number };
};

type Query = <T = unknown>(sql: string, params?: unknown[]) => Promise<T[]>;

const defaultQuery: Query = (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params) as Promise<any[]>;

async function soft<T>(label: string, fallback: T, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    console.warn(`[admin-stock] ${label}:`, err instanceof Error ? err.message.slice(0, 160) : err);
    return fallback;
  }
}

export async function readStockOverview(q: Query = defaultQuery, now = new Date()): Promise<StockOverview> {
  const [present, galaxus, sold] = await Promise.all([
    soft("present", { own: 0, partner: 0 }, async () => {
      const rows = await q<{ ownerKind: string; n: number }>(`SELECT "ownerKind", count(*)::int AS n FROM "WarehouseUnit" WHERE "presence" = 'PRESENT' GROUP BY 1`);
      const own = rows.filter((r) => r.ownerKind === "OWN").reduce((s, r) => s + Number(r.n), 0);
      const partner = rows.filter((r) => r.ownerKind !== "OWN").reduce((s, r) => s + Number(r.n), 0);
      return { own, partner };
    }),
    soft("galaxus", null as StockOverview["galaxus"], async () => {
      const rows = await q<{ state: string; barcodes: number; pairs: number; checkedAt: Date | null }>(
        `SELECT "state", count(*)::int AS barcodes, coalesce(sum("pairs"), 0)::int AS pairs, max("checkedAt") AS "checkedAt" FROM "WarehouseGalaxusStatus" GROUP BY 1`
      );
      if (!rows.length) return null;
      const reasons = await q<{ reason: string | null; pairs: number }>(
        `SELECT "reason", coalesce(sum("pairs"), 0)::int AS pairs FROM "WarehouseGalaxusStatus" WHERE "state" <> 'LIVE' AND "reason" IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 1`
      );
      const checkedAt = rows.map((r) => (r.checkedAt ? new Date(r.checkedAt) : null)).filter((d): d is Date => d !== null).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
      return {
        states: rows.map((r) => ({ state: r.state, barcodes: Number(r.barcodes), pairs: Number(r.pairs) })),
        checkedAt: checkedAt ? checkedAt.toISOString() : null,
        topReason: reasons[0]?.reason ?? null,
      };
    }),
    soft("sold", { own7: 0, own30: 0, partner7: 0, partner30: 0, ownRevenue30Chf: 0 }, async () => {
      const rows = await q<{ ownerKind: string; s7: number; s30: number; revenue30: number | null }>(
        `SELECT u."ownerKind",
                count(*) FILTER (WHERE u."outAt" >= $1::timestamptz - interval '7 days')::int AS s7,
                count(*) FILTER (WHERE u."outAt" >= $1::timestamptz - interval '30 days')::int AS s30,
                sum((a."terms"->>'priceChf')::float8) FILTER (WHERE u."outAt" >= $1::timestamptz - interval '30 days') AS revenue30
         FROM "WarehouseUnit" u
         LEFT JOIN LATERAL (SELECT x."terms" FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" ORDER BY x."createdAt" DESC LIMIT 1) a ON true
         WHERE u."presence" = 'OUT' AND u."outReason" = 'SOLD' AND u."outAt" >= $1::timestamptz - interval '30 days'
         GROUP BY 1`,
        [now.toISOString()]
      );
      const own = rows.find((r) => r.ownerKind === "OWN");
      const partners = rows.filter((r) => r.ownerKind !== "OWN");
      return {
        own7: Number(own?.s7 ?? 0),
        own30: Number(own?.s30 ?? 0),
        partner7: partners.reduce((s, r) => s + Number(r.s7), 0),
        partner30: partners.reduce((s, r) => s + Number(r.s30), 0),
        ownRevenue30Chf: Math.round(Number(own?.revenue30 ?? 0)),
      };
    }),
  ]);
  return { at: now.toISOString(), present, galaxus, sold };
}

/** Pairs Galaxus sells, and pairs it does not, from the state counts. */
export function galaxusSplit(states: GalaxusStateCount[] | null | undefined): { live: number; notLive: number } {
  let live = 0;
  let notLive = 0;
  for (const s of states ?? []) {
    if (s.state === "LIVE") live += s.pairs;
    else notLive += s.pairs;
  }
  return { live, notLive };
}
