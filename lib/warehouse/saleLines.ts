import { Prisma } from "@prisma/client";
import { isSalesLinkEnabled } from "./config";
import type { WarehouseConn, WarehouseDb } from "./db";
import { invalid, isWarehouseError, notFound } from "./errors";
import { assertWritesEnabled } from "./operations";
import { listAllocationsForLines, listSaleCandidates, releaseReservation, reservationTouched, shipReservation, type SaleAllocationView, type SaleCandidate } from "./sales";
import { SYSTEM_ACTOR } from "./types";

/**
 * Order lines the channels serve from the warehouse stock (lot 2).
 *
 * The warehouse does not read orders. A *source* (given by the application, see setSaleLineSource) tells it
 * which lines are open and, for a line that is no longer open, what became of it. The warehouse keeps what
 * it was told and answers one question: for each line, has the pair that leaves (or left) been named?
 *
 *   OPEN       the parcel is still to ship: pick a pair, reserve it
 *   SHIPPED    the parcel left: its reserved pair leaves the stock by itself; with no reserved pair,
 *              someone names the pair that was in the parcel
 *   CANCELLED  nothing will ship: a reserved pair must be put back by a person (never by itself)
 *
 * A line that disappears from the open list is never concluded from its absence: only the source's answer
 * (shipped / cancelled) closes it. Without an answer it stays open.
 */

export type SaleLineState = "OPEN" | "SHIPPED" | "CANCELLED" | "CLOSED";

export type SaleLineInput = {
  channel: string;
  /** What a person reads (order number). */
  orderRef: string;
  /** The source's own order key, when it differs from the label. */
  orderKey?: string | null;
  lineRef: string;
  gtin?: string | null;
  productName: string;
  sizeLabel?: string | null;
  customerName?: string | null;
  express?: boolean | null;
  orderDate?: string | Date | null;
  /** Units still to ship from the stock. */
  openQuantity: number;
};

export type SaleLineRow = {
  id: string;
  channel: string;
  orderRef: string;
  orderKey: string | null;
  lineRef: string;
  gtin: string | null;
  productName: string;
  sizeLabel: string | null;
  customerName: string | null;
  express: boolean | null;
  orderDate: string | null;
  quantity: number;
  openQuantity: number;
  state: SaleLineState;
  stateNote: string | null;
  dismissedAt: string | null;
  dismissReason: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  closedAt: string | null;
};

export type LineFate = { channel: string; lineRef: string; fate: "SHIPPED" | "CANCELLED"; note?: string | null };

export type SaleLineSource = {
  /** Every line currently to ship from the stock, as far as the source can list them (may be capped). */
  listOpen(): Promise<SaleLineInput[]>;
  /** What became of lines that are no longer listed. Lines without a sure answer are left out. */
  resolveFates(lines: SaleLineRow[]): Promise<LineFate[]>;
  /**
   * Reserved pairs whose own label went into a parcel that left, with the number of units of their line that left. Asked
   * so that the pairs of a line shipped in several parcels leave the stock one by one, each with its own parcel.
   */
  leftPairs?(): Promise<LeftPair[]>;
  /**
   * How many units of each of these lines really left (a line of two with one unit cancelled left with one). Asked for
   * shipped lines that still hold reserved pairs, so that no more pairs leave the stock than units left.
   */
  goneUnits?(lines: { channel: string; lineRef: string }[]): Promise<{ channel: string; lineRef: string; gone: number }[]>;
};

export type LeftPair = { allocationId: string; channel: string; lineRef: string; gone: number };

let source: SaleLineSource | null = null;
/** Wired once by the application (the route file), like the catalogue lookups and the print sender. */
export function setSaleLineSource(next: SaleLineSource | null): void {
  source = next;
}
export function hasSaleLineSource(): boolean {
  return source !== null;
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const clip = (v: unknown, max: number): string | null => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

export function saleLineId(channel: string, lineRef: string): string {
  return `${String(channel).trim().toUpperCase()}:${String(lineRef).trim()}`;
}

function toRow(r: any): SaleLineRow {
  return {
    id: r.id,
    channel: r.channel,
    orderRef: r.orderRef,
    orderKey: r.orderKey ?? null,
    lineRef: r.lineRef,
    gtin: r.gtin ?? null,
    productName: r.productName,
    sizeLabel: r.sizeLabel ?? null,
    customerName: r.customerName ?? null,
    express: r.express ?? null,
    orderDate: iso(r.orderDate),
    quantity: Number(r.quantity),
    openQuantity: Number(r.openQuantity),
    state: r.state,
    stateNote: r.stateNote ?? null,
    dismissedAt: iso(r.dismissedAt),
    dismissReason: r.dismissReason ?? null,
    firstSeenAt: iso(r.firstSeenAt) as string,
    lastSeenAt: iso(r.lastSeenAt) as string,
    closedAt: iso(r.closedAt),
  };
}

const COLUMNS = Prisma.sql`"id", "channel", "orderRef", "orderKey", "lineRef", "gtin", "productName", "sizeLabel", "customerName", "express",
  "orderDate", "quantity", "openQuantity", "state", "stateNote", "dismissedAt", "dismissReason", "firstSeenAt", "lastSeenAt", "closedAt"`;

/**
 * Record what is open right now. A known line is refreshed; a line that had been closed and is listed again
 * is open again (the parcel did not leave after all, or more units are asked).
 */
export async function recordOpenLines(conn: WarehouseConn, lines: SaleLineInput[]): Promise<{ recorded: number }> {
  let recorded = 0;
  const seen = new Set<string>();
  for (const line of lines) {
    const channel = String(line.channel ?? "").trim().toUpperCase();
    const lineRef = String(line.lineRef ?? "").trim();
    const orderRef = String(line.orderRef ?? "").trim();
    if (!/^[A-Z0-9_]{2,32}$/.test(channel) || !lineRef || lineRef.length > 160 || !orderRef) continue;
    const id = saleLineId(channel, lineRef);
    if (seen.has(id)) continue;
    seen.add(id);
    const open = Math.max(1, Math.min(999, Math.trunc(Number(line.openQuantity) || 1)));
    const orderDate = line.orderDate ? new Date(line.orderDate) : null;
    await conn.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseSaleLine" ("id", "channel", "orderRef", "orderKey", "lineRef", "gtin", "productName", "sizeLabel", "customerName",
                                       "express", "orderDate", "quantity", "openQuantity", "state")
      VALUES (${id}, ${channel}, ${orderRef.slice(0, 120)}, ${clip(line.orderKey, 160)}, ${lineRef}, ${clip(line.gtin, 32)},
              ${clip(line.productName, 300) ?? "Article"}, ${clip(line.sizeLabel, 40)}, ${clip(line.customerName, 160)},
              ${line.express ?? null}, ${orderDate && !Number.isNaN(orderDate.getTime()) ? orderDate : null}, ${open}, ${open}, 'OPEN')
      ON CONFLICT ("channel", "lineRef") DO UPDATE SET
        "orderRef" = EXCLUDED."orderRef",
        "orderKey" = coalesce(EXCLUDED."orderKey", "WarehouseSaleLine"."orderKey"),
        "gtin" = coalesce(EXCLUDED."gtin", "WarehouseSaleLine"."gtin"),
        "productName" = EXCLUDED."productName",
        "sizeLabel" = coalesce(EXCLUDED."sizeLabel", "WarehouseSaleLine"."sizeLabel"),
        "customerName" = coalesce(EXCLUDED."customerName", "WarehouseSaleLine"."customerName"),
        "express" = coalesce(EXCLUDED."express", "WarehouseSaleLine"."express"),
        "orderDate" = coalesce(EXCLUDED."orderDate", "WarehouseSaleLine"."orderDate"),
        "openQuantity" = EXCLUDED."openQuantity",
        -- Units asked in all: the most ever seen open, plus what already left when a closed line opens again.
        "quantity" = GREATEST(
          "WarehouseSaleLine"."quantity",
          EXCLUDED."openQuantity" + CASE WHEN "WarehouseSaleLine"."state" = 'OPEN' THEN 0 ELSE (
            SELECT count(*)::int FROM "WarehouseSaleAllocation" a
            WHERE a."channel" = "WarehouseSaleLine"."channel" AND a."lineRef" = "WarehouseSaleLine"."lineRef" AND a."status" = 'SHIPPED') END),
        "state" = 'OPEN',
        "stateNote" = CASE WHEN "WarehouseSaleLine"."state" = 'OPEN' THEN "WarehouseSaleLine"."stateNote" ELSE NULL END,
        "closedAt" = NULL,
        "lastSeenAt" = now(),
        "updatedAt" = now()`);
    recorded += 1;
  }
  return { recorded };
}

/** The source's answer for lines that are no longer open. Only an OPEN line changes. */
export async function applyLineFates(conn: WarehouseConn, fates: LineFate[]): Promise<{ closed: number }> {
  let closed = 0;
  for (const f of fates) {
    if (f.fate !== "SHIPPED" && f.fate !== "CANCELLED") continue;
    closed += await conn.$executeRaw(Prisma.sql`
      UPDATE "WarehouseSaleLine"
      SET "state" = ${f.fate}, "stateNote" = ${clip(f.note, 300)}, "openQuantity" = 0, "closedAt" = now(), "updatedAt" = now()
      WHERE "id" = ${saleLineId(f.channel, f.lineRef)} AND "state" = 'OPEN'`);
  }
  return { closed };
}

export async function getSaleLine(conn: WarehouseConn, channel: string, lineRef: string): Promise<SaleLineRow> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`SELECT ${COLUMNS} FROM "WarehouseSaleLine" WHERE "id" = ${saleLineId(channel, lineRef)}`);
  if (!rows[0]) throw notFound("Ligne de commande");
  return toRow(rows[0]);
}

/**
 * "This line asks nothing from the labelled stock" (served from another stock, already handled by hand).
 * Reversible: restoreLine. A reserved pair is not touched.
 */
export async function dismissLine(conn: WarehouseConn, input: { channel: string; lineRef: string; reason: string }): Promise<SaleLineRow> {
  assertWritesEnabled();
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 3) throw invalid("Motif requis pour écarter une ligne.");
  const line = await getSaleLine(conn, input.channel, input.lineRef);
  await conn.$executeRaw(Prisma.sql`
    UPDATE "WarehouseSaleLine" SET "dismissedAt" = now(), "dismissReason" = ${reason.slice(0, 300)}, "updatedAt" = now() WHERE "id" = ${line.id}`);
  return getSaleLine(conn, input.channel, input.lineRef);
}

export async function restoreLine(conn: WarehouseConn, input: { channel: string; lineRef: string }): Promise<SaleLineRow> {
  assertWritesEnabled();
  const line = await getSaleLine(conn, input.channel, input.lineRef);
  await conn.$executeRaw(Prisma.sql`
    UPDATE "WarehouseSaleLine" SET "dismissedAt" = NULL, "dismissReason" = NULL, "updatedAt" = now() WHERE "id" = ${line.id}`);
  return getSaleLine(conn, input.channel, input.lineRef);
}

export type SettleProblem = { allocationId: string; unitId: string; channel: string; lineRef: string; orderRef: string; code: string; message: string };

type HeldRow = { id: string; unitId: string; channel: string; lineRef: string; orderRef: string; terms: unknown; createdAt: Date; out: number };

/**
 * A reserved pair whose parcel left leaves the stock, with no gesture: the reservation said which pair it was.
 * One action key per reservation, so a second pass changes nothing. A pair that cannot leave is reported, not forced.
 *
 * `gone` (line id → units of the line that left, from the source): never more pairs out than units that left. A line
 * of two whose customer cancelled one unit held two reserved pairs and sent both out of the stock, one of them still on
 * its shelf. Past that number the pairs a person handled leave first; a pair reserved automatically that nobody
 * touched goes back on sale by itself; any other stays reserved for a person to say which one left. Without `gone`
 * for a line, every reserved pair of it leaves, as before.
 */
export async function settleShippedLines(db: WarehouseDb, opts: { gone?: Map<string, number> } = {}): Promise<{ shipped: number; released: number; problems: SettleProblem[] }> {
  const rows = await db.$queryRaw<HeldRow[]>(Prisma.sql`
    SELECT a."id", a."unitId", a."channel", a."lineRef", a."orderRef", a."terms", a."createdAt",
           (SELECT COUNT(*)::int FROM "WarehouseSaleAllocation" o WHERE o."channel" = a."channel" AND o."lineRef" = a."lineRef" AND o."status" = 'SHIPPED') AS "out"
    FROM "WarehouseSaleAllocation" a
    JOIN "WarehouseSaleLine" l ON l."channel" = a."channel" AND l."lineRef" = a."lineRef"
    WHERE a."status" = 'ACTIVE' AND l."state" = 'SHIPPED'
    ORDER BY a."createdAt"`);
  const byLine = new Map<string, HeldRow[]>();
  for (const r of rows) {
    const key = saleLineId(r.channel, r.lineRef);
    byLine.set(key, [...(byLine.get(key) ?? []), r]);
  }
  let shipped = 0;
  let released = 0;
  const problems: SettleProblem[] = [];
  for (const [key, held] of byLine) {
    const gone = opts.gone?.get(key);
    if (gone === 0) {
      // The line is closed as shipped but the source counts no unit gone: nothing leaves and nothing is given back by
      // itself. A person says what happened.
      for (const r of held) {
        problems.push({ allocationId: r.id, unitId: r.unitId, channel: r.channel, lineRef: r.lineRef, orderRef: r.orderRef, code: "LINE_NOT_LEFT", message: `Commande ${r.orderRef} notée expédiée, mais aucune unité partie : paire laissée réservée.` });
      }
      continue;
    }
    let room = gone === undefined ? Number.POSITIVE_INFINITY : Math.max(0, gone - Number(held[0].out));
    let order = held.map((r) => ({ r, touched: false }));
    if (held.length > room) {
      order = [];
      for (const r of held) order.push({ r, touched: await reservationTouched(db, r) });
      // The pair a person scanned for the parcel is the one that left.
      order.sort((a, b) => Number(b.touched) - Number(a.touched));
    }
    for (const { r, touched } of order) {
      const base = { allocationId: r.id, unitId: r.unitId, channel: r.channel, lineRef: r.lineRef, orderRef: r.orderRef };
      try {
        if (room > 0) {
          await shipReservation(db, { opKey: `settle:${r.id}`, allocationId: r.id, note: `Commande ${r.orderRef} expédiée` }, SYSTEM_ACTOR);
          shipped += 1;
          room -= 1;
        } else if ((r.terms as { auto?: unknown } | null)?.auto === true && !touched) {
          await releaseReservation(db, { opKey: `settle-surplus:${r.id}`, allocationId: r.id, reason: `Commande ${r.orderRef} : unité annulée, paire restée en stock` }, SYSTEM_ACTOR);
          released += 1;
        } else {
          problems.push({ ...base, code: "SURPLUS_RESERVATION", message: `Commande ${r.orderRef} : plus de paires réservées que d'unités parties. Dire laquelle est partie.` });
        }
      } catch (err) {
        if (!isWarehouseError(err)) throw err;
        problems.push({ ...base, code: err.code, message: err.message });
      }
    }
  }
  return { shipped, released, problems };
}

/**
 * A line shipped in several parcels: the pair whose label was in a parcel that left leaves the stock now, without
 * waiting for the last one. Never more pairs than the units that left: past that number the label and the count
 * disagree, and a person decides.
 */
export async function settleLeftPairs(db: WarehouseDb, pairs: LeftPair[]): Promise<{ shipped: number; problems: SettleProblem[] }> {
  let shipped = 0;
  const problems: SettleProblem[] = [];
  for (const p of pairs) {
    const [a] = await db.$queryRaw<{ unitId: string; orderRef: string; status: string; out: number }[]>(Prisma.sql`
      SELECT a."unitId", a."orderRef", a."status",
             (SELECT COUNT(*)::int FROM "WarehouseSaleAllocation" o WHERE o."channel" = a."channel" AND o."lineRef" = a."lineRef" AND o."status" = 'SHIPPED') AS "out"
      FROM "WarehouseSaleAllocation" a WHERE a."id" = ${p.allocationId}`);
    if (!a || a.status !== "ACTIVE" || Number(a.out) >= p.gone) continue;
    try {
      await shipReservation(db, { opKey: `settle:${p.allocationId}`, allocationId: p.allocationId, note: `Commande ${a.orderRef} : paire partie, le reste de la ligne suit` }, SYSTEM_ACTOR);
      shipped += 1;
    } catch (err) {
      if (!isWarehouseError(err)) throw err;
      problems.push({ allocationId: p.allocationId, unitId: a.unitId, channel: p.channel, lineRef: p.lineRef, orderRef: a.orderRef, code: err.code, message: err.message });
    }
  }
  return { shipped, problems };
}

export type SyncResult = { enabled: boolean; listed: number; recorded: number; closed: number; shipped: number; problems: SettleProblem[]; at: string };

/**
 * One pass: record what is open, ask the source about open lines it no longer lists, let reserved pairs of
 * shipped lines leave. Safe to run as often as wanted (every step is idempotent).
 */
export async function syncSaleLines(db: WarehouseDb): Promise<SyncResult> {
  const at = new Date().toISOString();
  if (!isSalesLinkEnabled() || !source) return { enabled: false, listed: 0, recorded: 0, closed: 0, shipped: 0, problems: [], at };
  assertWritesEnabled();
  const open = await source.listOpen();
  const { recorded } = await recordOpenLines(db, open);
  const listed = new Set(open.map((l) => saleLineId(l.channel, l.lineRef)));
  const stored = await db.$queryRaw<any[]>(Prisma.sql`SELECT ${COLUMNS} FROM "WarehouseSaleLine" WHERE "state" = 'OPEN' ORDER BY "lastSeenAt"`);
  const absent = stored.map(toRow).filter((l) => !listed.has(l.id));
  let closed = 0;
  if (absent.length) {
    const known = new Set(absent.map((l) => l.id));
    const fates = (await source.resolveFates(absent)).filter((f) => known.has(saleLineId(f.channel, f.lineRef)));
    closed = (await applyLineFates(db, fates)).closed;
  }
  // First the pairs whose own label went into a parcel that left (the surest evidence of which pair it was), then the
  // other reserved pairs of shipped lines, never past the number of units that left.
  const left = source.leftPairs ? await settleLeftPairs(db, await source.leftPairs()) : { shipped: 0, problems: [] };
  const held = source.goneUnits
    ? await db.$queryRaw<{ channel: string; lineRef: string }[]>(Prisma.sql`
        SELECT DISTINCT a."channel", a."lineRef" FROM "WarehouseSaleAllocation" a
        JOIN "WarehouseSaleLine" l ON l."channel" = a."channel" AND l."lineRef" = a."lineRef"
        WHERE a."status" = 'ACTIVE' AND l."state" = 'SHIPPED'`)
    : [];
  const gone = source.goneUnits && held.length ? new Map((await source.goneUnits(held)).map((g) => [saleLineId(g.channel, g.lineRef), g.gone])) : undefined;
  const settled = await settleShippedLines(db, { gone });
  return { enabled: true, listed: open.length, recorded, closed, shipped: settled.shipped + left.shipped, problems: [...settled.problems, ...left.problems], at };
}

// ───────────────────────────── Board ─────────────────────────────

export type BoardLine = SaleLineRow & {
  /** Pairs reserved and still in the stock. */
  reserved: SaleAllocationView[];
  /** Pairs that left for this line. */
  shipped: SaleAllocationView[];
  /** Pairs in the stock that answer to the line's GTIN and are free. */
  candidates: SaleCandidate[];
  /** Units still waiting for a pair to be named. */
  missing: number;
};

export type SaleBoard = {
  enabled: boolean;
  /** Parcel still to ship: pairs to pick and reserve (missing > 0) or ready (missing = 0). */
  toPrepare: BoardLine[];
  /** Parcel left with no pair named, and a matching pair is still counted in the stock. */
  toName: BoardLine[];
  /** Nothing will ship but a pair is still reserved: put it back. */
  toPutBack: BoardLine[];
  /** Open lines the labelled stock cannot serve (no matching pair): information only. */
  elsewhere: BoardLine[];
  /** Lines put aside by a person (reversible). */
  dismissed: BoardLine[];
  counts: { toPick: number; ready: number; toName: number; toPutBack: number; elsewhere: number };
};

const EMPTY_BOARD: SaleBoard = {
  enabled: false,
  toPrepare: [],
  toName: [],
  toPutBack: [],
  elsewhere: [],
  dismissed: [],
  counts: { toPick: 0, ready: 0, toName: 0, toPutBack: 0, elsewhere: 0 },
};

/** How long a closed line keeps asking for the pair that left (days). */
const CLOSED_WINDOW_DAYS = 45;

/** What the logistics desk must do about sales, from the recorded lines (no call to the source). */
export async function getSaleBoard(conn: WarehouseConn): Promise<SaleBoard> {
  if (!isSalesLinkEnabled()) return EMPTY_BOARD;
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT ${COLUMNS} FROM "WarehouseSaleLine" l
    WHERE l."state" = 'OPEN'
       OR (l."state" IN ('SHIPPED', 'CANCELLED') AND l."closedAt" >= now() - (${CLOSED_WINDOW_DAYS}::int * interval '1 day'))
       OR EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" a WHERE a."channel" = l."channel" AND a."lineRef" = l."lineRef" AND a."status" = 'ACTIVE')
    ORDER BY (l."express" IS TRUE) DESC, l."orderDate" NULLS LAST, l."firstSeenAt"`);
  const lines = rows.map(toRow);
  if (lines.length === 0) return { ...EMPTY_BOARD, enabled: true };

  const allocations = await listAllocationsForLines(conn, lines);
  const byLine = new Map<string, SaleAllocationView[]>();
  for (const a of allocations) {
    const key = saleLineId(a.channel, a.lineRef ?? "");
    byLine.set(key, [...(byLine.get(key) ?? []), a]);
  }
  const gtins = [...new Set(lines.map((l) => l.gtin).filter((g): g is string => Boolean(g)))];
  // The channels already sold the pair: a deposit kept as "stockage seul" is shown, with its warning.
  const candidates = await listSaleCandidates(conn, gtins, { allowStorageOnly: true });
  const byGtin = new Map<string, SaleCandidate[]>();
  for (const c of candidates) byGtin.set(c.gtin, [...(byGtin.get(c.gtin) ?? []), c]);

  const board: SaleBoard = { ...EMPTY_BOARD, enabled: true, toPrepare: [], toName: [], toPutBack: [], elsewhere: [], dismissed: [], counts: { ...EMPTY_BOARD.counts } };
  for (const line of lines) {
    const mine = byLine.get(line.id) ?? [];
    const reserved = mine.filter((a) => a.status === "ACTIVE");
    const shipped = mine.filter((a) => a.status === "SHIPPED");
    const free = line.gtin ? (byGtin.get(line.gtin) ?? []) : [];
    const base = { ...line, reserved, shipped, candidates: free };

    if (line.state === "CANCELLED") {
      if (reserved.length) {
        board.toPutBack.push({ ...base, candidates: [], missing: 0 });
        board.counts.toPutBack += reserved.length;
      }
      continue;
    }
    if (line.dismissedAt) {
      // A reserved pair still needs its outcome even on a line put aside.
      if (line.state === "OPEN" || reserved.length) board.dismissed.push({ ...base, missing: 0 });
      continue;
    }
    if (line.state === "OPEN") {
      const missing = Math.max(0, line.openQuantity - reserved.length);
      if (missing > 0 && free.length === 0 && reserved.length === 0) {
        board.elsewhere.push({ ...base, missing });
        board.counts.elsewhere += 1;
        continue;
      }
      board.toPrepare.push({ ...base, missing });
      if (missing > 0) board.counts.toPick += missing;
      else board.counts.ready += 1;
      continue;
    }
    if (line.state === "SHIPPED") {
      const missing = Math.max(0, line.quantity - shipped.length);
      // No matching pair in the stock: the parcel was served from elsewhere, nothing is left to correct.
      if (reserved.length || (missing > 0 && free.length > 0)) {
        board.toName.push({ ...base, missing });
        board.counts.toName += Math.max(missing, reserved.length);
      }
    }
  }
  return board;
}
