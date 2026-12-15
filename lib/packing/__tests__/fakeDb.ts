import type { Prisma } from "@prisma/client";

/**
 * A stand-in for the database behind lib/packing/cartons.ts: it answers each tagged statement
 * (the leading comment, packing:<op>) from memory and enforces the SAME uniqueness the migration puts in the
 * partial indexes (one open pair per unit of a line, per shelf pair and per label; one open BOX per station and
 * site; one open ORDER parcel per order, on any station). It tests what the code does with the database's answers, not the SQL text itself.
 *
 * The order of the values is the order of the `${}` of each statement in cartons.ts (SQL fragments excluded).
 */

type Carton = { id: string; channel: string; boxKey: string; kind: string; label: string; orderKey: string | null; createdByStation: string; createdByLabel: string; updatedByStation: string | null; closedAt: number | null };
type Entry = {
  id: string;
  cartonId: string;
  channel: string;
  orderKey: string | null;
  lineRef: string;
  unitIndex: number;
  unitId: string | null;
  labelCode: string | null;
  payload: unknown;
  addedByStation: string;
  addedAt: Date;
  closedAt: number | null;
  closeReason: string | null;
};

export function makeFakePackingDb() {
  const cartons: Carton[] = [];
  const entries: Entry[] = [];
  const log: string[] = [];
  let tick = 0;
  const state = { missing: false, calls: 0, failNext: null as Error | null };

  const row = (e: Entry) => {
    const c = cartons.find((x) => x.id === e.cartonId)!;
    return { ...e, kind: c.kind, boxKey: c.boxKey, cartonLabel: c.label, station: c.createdByStation, stationLabel: c.createdByLabel };
  };
  const open = (e: Entry) => e.closedAt === null;

  async function $queryRaw(query: Prisma.Sql): Promise<unknown[]> {
    state.calls += 1;
    if (state.missing) {
      const err = Object.assign(new Error('Invalid `prisma.$queryRaw()` invocation: relation "PackingCarton" does not exist'), { code: "P2010", meta: { code: "42P01", message: 'relation "PackingCarton" does not exist' } });
      throw err;
    }
    if (state.failNext) {
      const err = state.failNext;
      state.failNext = null;
      throw err;
    }
    const op = /\/\* packing:([a-z-]+) \*\//.exec(query.sql)?.[1] ?? "?";
    const v = query.values as unknown[];
    log.push(op);
    switch (op) {
      case "list":
        return entries
          .filter((e) => open(e) && (v[0] === null || cartons.find((c) => c.id === e.cartonId)?.kind === v[0])).sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime()).map(row);
      case "carton-find": {
        // An ORDER parcel is found whatever station opened it; a BOX only for the asking station.
        const [channel, boxKey, kind, station] = v;
        const c = cartons.find((x) => x.closedAt === null && x.channel === channel && x.boxKey === boxKey && x.kind === kind && (kind === "ORDER" || x.createdByStation === station));
        return c ? [{ id: c.id, label: c.label, createdByStation: c.createdByStation, createdByLabel: c.createdByLabel }] : [];
      }
      case "carton-find-own": {
        const [channel, boxKey, kind, station] = v;
        const c = cartons.find((x) => x.closedAt === null && x.channel === channel && x.boxKey === boxKey && x.kind === kind && x.createdByStation === station);
        return c ? [{ id: c.id }] : [];
      }
      case "carton-open": {
        const [id, channel, boxKey, kind, label, orderKey, station, stationLabel, updatedBy] = v as string[];
        const clash = cartons.some((x) => x.closedAt === null && x.channel === channel && x.boxKey === boxKey && x.kind === kind && (kind === "ORDER" || x.createdByStation === station));
        if (clash) return []; // ON CONFLICT DO NOTHING
        cartons.push({ id, channel, boxKey, kind, label, orderKey: orderKey ?? null, createdByStation: station, createdByLabel: stationLabel, updatedByStation: updatedBy, closedAt: null });
        return [{ id }];
      }
      case "entry-add": {
        const [id, channel, orderKey, lineRef, unitIndex, unitId, labelCode, payload, station, cartonId] = v as [string, string, string | null, string, number, string | null, string | null, string, string, string];
        const carton = cartons.find((c) => c.id === cartonId && c.closedAt === null);
        if (!carton) return [];
        const clash = entries.some(
          (e) => open(e) && ((e.channel === channel && e.lineRef === lineRef && e.unitIndex === Number(unitIndex)) || (unitId !== null && e.unitId === unitId) || (labelCode !== null && e.labelCode === labelCode))
        );
        if (clash) return []; // ON CONFLICT DO NOTHING
        entries.push({ id, cartonId, channel, orderKey, lineRef, unitIndex: Number(unitIndex), unitId, labelCode, payload: JSON.parse(payload), addedByStation: station, addedAt: new Date(Date.UTC(2026, 11, 10, 9, 0, ++tick)), closedAt: null, closeReason: null });
        return [{ id }];
      }
      case "carton-takeover": {
        const [station, label, , cartonId] = v as string[];
        const c = cartons.find((x) => x.id === cartonId && x.closedAt === null);
        if (c) Object.assign(c, { createdByStation: station, createdByLabel: label, updatedByStation: station });
        return c ? [{ id: c.id }] : [];
      }
      case "entry-same": {
        const [cartonId, channel, lineRef, unitIndex] = v as [string, string, string, number];
        return entries.filter((e) => open(e) && e.cartonId === cartonId && e.channel === channel && e.lineRef === lineRef && e.unitIndex === Number(unitIndex)).slice(0, 1).map(row);
      }
      case "carton-touch": {
        const [station, cartonId] = v as string[];
        const c = cartons.find((x) => x.id === cartonId);
        if (c) c.updatedByStation = station;
        return c ? [{ id: c.id }] : [];
      }
      case "entry-get":
        return entries.filter((e) => e.id === v[0]).map(row);
      case "entry-blockers": {
        const [channel, lineRef, unitIndex, unitId, labelCode] = v as [string, string, number, string | null, string | null];
        return entries
          .filter((e) => open(e) && ((e.channel === channel && e.lineRef === lineRef && e.unitIndex === Number(unitIndex)) || (unitId !== null && e.unitId === unitId) || (labelCode !== null && e.labelCode === labelCode)))
          .slice(0, 5)
          .map(row);
      }
      case "entry-release": {
        const [reason, id, channel, line, unitIndex] = v as [string, string | null, string, string | null, number];
        const hit = entries.filter((e) => open(e) && ((id !== null && e.id === id) || (line !== null && e.channel === channel && e.lineRef === line && e.unitIndex === Number(unitIndex))));
        for (const e of hit) {
          e.closedAt = ++tick;
          e.closeReason = reason;
        }
        return hit.map((e) => ({ id: e.id, cartonId: e.cartonId }));
      }
      case "carton-release": {
        const [reason, cartonId] = v as string[];
        const hit = entries.filter((e) => open(e) && e.cartonId === cartonId);
        for (const e of hit) {
          e.closedAt = ++tick;
          e.closeReason = reason;
        }
        return hit.map((e) => ({ id: e.id }));
      }
      case "carton-lock":
        return cartons.filter((c) => c.closedAt === null && (v[0] as string[]).includes(c.id)).map((c) => ({ id: c.id }));
      case "carton-close": {
        const [station, ids] = v as [string, string[]];
        const hit = cartons.filter((c) => c.closedAt === null && ids.includes(c.id) && !entries.some((e) => e.cartonId === c.id && open(e)));
        for (const c of hit) {
          c.closedAt = ++tick;
          c.updatedByStation = station;
        }
        return hit.map((c) => ({ id: c.id }));
      }
      case "carton-open-count":
        return [{ n: BigInt(entries.filter((e) => open(e) && e.cartonId === v[0]).length) }];
      default:
        throw new Error(`Statement not known to the fake database: ${query.sql.slice(0, 80)}`);
    }
  }

  return { db: { $queryRaw, $transaction: <T>(run: (tx: unknown) => Promise<T>) => run({ $queryRaw }) } as never, state, cartons, entries, log };
}
