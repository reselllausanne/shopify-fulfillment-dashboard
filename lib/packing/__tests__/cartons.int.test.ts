import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { orderLane, type OrderEntry } from "@/app/warehouse/emballage/pack";
import { addEntry, closeCarton, isMissingTableError, listOpenEntries, releaseEntries } from "../cartons";
import { boxLane } from "../lanes";
import { createPackingStore } from "../store";
import { boxItemOf, type CartonItem, type PackingSessionEntry } from "../types";

/**
 * The SQL of lib/packing/cartons.ts and of the migration 20261210210000_packing_cartons, run for real.
 *
 * Integration suite on a THROWAWAY local database only (skipped without PACKING_TEST_DATABASE_URL):
 *
 *   createdb warehouse_packtest   (or CREATE DATABASE) on the local Postgres, baseline schema + this migration applied, then
 *   PACKING_TEST_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_packtest npx vitest run lib/packing/__tests__/cartons.int.test.ts
 *
 * It writes (and tidies up) its own rows; a URL that is not local, or whose database name is not a "packtest" one,
 * is refused: this suite must never touch a shared, live or other test database.
 */

const URL_ = process.env.PACKING_TEST_DATABASE_URL ?? "";
const local = /^postgres(ql)?:\/\/[^/@]*@(127\.0\.0\.1|localhost)[:/]/.test(URL_);
const throwaway = /\/[a-z0-9_]*packtest[a-z0-9_]*(\?|$)/i.test(URL_);
if (URL_ && (!local || !throwaway)) throw new Error("PACKING_TEST_DATABASE_URL must be a local throwaway database (127.0.0.1, name containing 'packtest').");
const HAS_DB = Boolean(URL_);

const holder = vi.hoisted(() => ({ prisma: null as unknown }));
vi.mock("@/app/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_t, key) => (holder.prisma as Record<string, unknown>)[key as string] }),
}));

import { DELETE, GET, POST } from "@/app/api/scan-awb/packing-session/cartons/route";
import { POST as CLOSE } from "@/app/api/scan-awb/packing-session/cartons/close/route";

const run = randomUUID().replace(/-/g, "").slice(0, 8);
const id = (s: string) => `${run}-${s}`;
let db: PrismaClient;

const station = (n: string) => ({ id: id(`st-${n}`), label: `Poste ${n}` });
const A = station("a");
const B = station("b");
const C = station("c");

const boxEntry = (line: string, extra: Partial<PackingSessionEntry> = {}): PackingSessionEntry => ({
  scannedAt: "2026-12-10T09:00:00.000Z",
  scanCode: "0195866123456",
  galaxusOrderId: "G-1",
  galaxusOrderDbId: id("order-1"),
  galaxusOrderNumber: "1",
  orderDate: "2026-12-01T00:00:00.000Z",
  lineId: id(line),
  lineNumber: 1,
  unitIndex: 0,
  supplierPid: "STX_0195866123456",
  gtin: "0195866123456",
  productName: "Modèle « é » — 日本",
  sizeEU: "42",
  physicalDeliveryNoteRequired: false,
  boxKey: id("wohlen"),
  boxLabel: "Wohlen",
  resolvedVia: "gtin",
  ...extra,
});
const addBox = (st: { id: string; label: string }, line: string, extra: Partial<PackingSessionEntry> = {}) => addEntry(db, { station: st, item: boxItemOf(boxEntry(line, extra)) });

const parcel = (order: string, line: string, extra: Partial<CartonItem> = {}): CartonItem => ({
  kind: "ORDER",
  channel: "SHOPIFY",
  boxKey: `SHOPIFY:${id(order)}`,
  boxLabel: `#${order}`,
  orderKey: id(order),
  lineRef: id(line),
  unitIndex: 0,
  unitId: null,
  labelCode: null,
  payload: { key: `SHOPIFY:${id(line)}:0`, parcel: `SHOPIFY:${id(order)}`, parcelLabel: `#${order}` },
  ...extra,
});
const addParcel = (st: { id: string; label: string }, order: string, line: string, extra: Partial<CartonItem> = {}) => addEntry(db, { station: st, item: parcel(order, line, extra) });

const openEntries = async () => (await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCartonEntry" WHERE "closedAt" IS NULL AND "cartonId" IN (SELECT "id" FROM "PackingCarton" WHERE "createdByStation" LIKE $1)`, `${run}-%`))[0].n;
const openCartons = async (kind?: string) =>
  (await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCarton" WHERE "closedAt" IS NULL AND "createdByStation" LIKE $1 AND ($2::text IS NULL OR "kind" = $2::text)`, `${run}-%`, kind ?? null))[0].n;
/** An open pair in a closed carton: the inconsistency the add / close statements must never leave. */
const orphans = async () =>
  (await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCartonEntry" e JOIN "PackingCarton" c ON c."id" = e."cartonId" WHERE e."closedAt" IS NULL AND c."closedAt" IS NOT NULL AND c."createdByStation" LIKE $1`, `${run}-%`))[0].n;

/** Runs a statement that the database must refuse; returns the Postgres error code. */
async function refused(sql: string, ...values: unknown[]): Promise<string> {
  try {
    await db.$executeRawUnsafe(sql, ...values);
  } catch (err) {
    const e = err as { code?: string; meta?: { code?: string; message?: string }; message?: string };
    return e.meta?.code ?? /(23505|23514|23503)/.exec(`${e.message}`)?.[1] ?? e.code ?? "?";
  }
  return "no error";
}

beforeAll(async () => {
  if (!HAS_DB) return;
  db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  holder.prisma = db;
  const there = await db.$queryRawUnsafe<{ a: string | null; b: string | null }[]>(`SELECT to_regclass('public."PackingCarton"')::text AS a, to_regclass('public."PackingCartonEntry"')::text AS b`);
  if (!there[0].a || !there[0].b) throw new Error("The packing tables are not on this database: apply the migration 20261210210000_packing_cartons first.");
});

afterAll(async () => {
  if (!HAS_DB) return;
  // Tidy up: our rows only (the entries go with their carton, ON DELETE CASCADE).
  await db.$executeRawUnsafe(`DELETE FROM "PackingCarton" WHERE "createdByStation" LIKE $1`, `${run}-%`);
  await db.$disconnect();
});

describe.skipIf(!HAS_DB)("open cartons — the SQL, for real", () => {
  it("adds a pair, lists it for every station, and returns what was stored (jsonb, UTC clock written by the database)", async () => {
    const added = await addBox(A, "l1", { warehouseUnitId: id("u-1"), labelCode: id("u-1-CH01") });
    expect(added.ok).toBe(true);
    const open = await listOpenEntries(db, "BOX");
    expect(open.available).toBe(true);
    const mine = open.available ? open.entries.filter((e) => e.station === A.id) : [];
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "BOX", channel: "GALAXUS_WAREHOUSE", lineRef: id("l1"), unitId: id("u-1"), labelCode: id("u-1-CH01"), stationLabel: "Poste a", cartonLabel: "Wohlen" });
    // The entry comes back exactly as stored, accents and kanji included.
    expect(mine[0].payload).toMatchObject({ productName: "Modèle « é » — 日本", boxKey: id("wohlen") });
    // The database wrote the time in UTC: right now, whatever this machine's time zone.
    expect(Math.abs(Date.now() - new Date(mine[0].addedAt).getTime())).toBeLessThan(10_000);
  });

  it("409: the same unit, the same shelf pair or the same label in a second open carton is refused, naming the first", async () => {
    await addBox(A, "l2", { warehouseUnitId: id("u-2"), labelCode: id("u-2-CH01") });
    const sameUnit = await addBox(B, "l2");
    expect(sameUnit).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "LINE_UNIT", cartonLabel: "Wohlen", station: A.id, stationLabel: "Poste a", sameCarton: false } });
    expect(sameUnit.ok === false && sameUnit.reason === "CONFLICT" && sameUnit.conflict.message).toBe("Cette unité est déjà dans le carton « Wohlen » du poste « Poste a ».");
    expect(await addBox(B, "l3", { warehouseUnitId: id("u-2") })).toMatchObject({ ok: false, conflict: { kind: "UNIT", stationLabel: "Poste a" } });
    expect(await addBox(B, "l4", { labelCode: id("u-2-CH01") })).toMatchObject({ ok: false, conflict: { kind: "LABEL", stationLabel: "Poste a" } });
    expect(await addBox(A, "l2")).toMatchObject({ ok: false, conflict: { sameCarton: true, message: "Cette paire est déjà dans ce carton." } });
    // Nothing of B's got in, and another pair of the same model is not in the way.
    expect(await addBox(B, "l5", { warehouseUnitId: id("u-5"), labelCode: id("u-5-CH01") })).toMatchObject({ ok: true });
  });

  it("the unique indexes themselves refuse what the code would not send (23505), the checks refuse bad values (23514)", async () => {
    const base = `INSERT INTO "PackingCartonEntry" ("id","cartonId","channel","lineRef","unitIndex","unitId","labelCode","payload","addedByStation") SELECT $1, c."id", $2, $3, $4::int, $5, $6, '{}'::jsonb, $7 FROM "PackingCarton" c WHERE c."boxKey" = $8 AND c."createdByStation" = $9 AND c."closedAt" IS NULL`;
    await addBox(A, "idx", { warehouseUnitId: id("u-idx"), labelCode: id("u-idx-CH01") });
    const into = (line: string, unit: string | null, label: string | null, unitIndex = 0) => refused(base, randomUUID(), "GALAXUS_WAREHOUSE", id(line), unitIndex, unit, label, A.id, id("wohlen"), A.id);
    expect(await into("idx", null, null)).toBe("23505"); // channel + line + unit
    expect(await into("other", id("u-idx"), null)).toBe("23505"); // shelf pair
    expect(await into("other", null, id("u-idx-CH01"))).toBe("23505"); // label
    expect(await into("other", null, null, 1)).toBe("no error"); // another unit, no pair, no label: fine
    // A second open BOX of one station and site, a second open parcel of one order, a bad kind, a bad close reason.
    const carton = (cid: string, channel: string, boxKey: string, kind: string, st: string) =>
      refused(`INSERT INTO "PackingCarton" ("id","channel","boxKey","kind","label","createdByStation","createdByLabel") VALUES ($1,$2,$3,$4,'x',$5,'x')`, cid, channel, boxKey, kind, st);
    expect(await carton(randomUUID(), "GALAXUS_WAREHOUSE", id("wohlen"), "BOX", A.id)).toBe("23505");
    expect(await carton(randomUUID(), "GALAXUS_WAREHOUSE", id("wohlen"), "BOX", C.id)).toBe("no error"); // another station: its own carton
    await addParcel(A, "idx-order", "idx-pl");
    expect(await carton(randomUUID(), "SHOPIFY", `SHOPIFY:${id("idx-order")}`, "ORDER", B.id)).toBe("23505"); // the order's parcel is open on A
    expect(await carton(randomUUID(), "SHOPIFY", `SHOPIFY:${id("idx-order2")}`, "WHATEVER", B.id)).toBe("23514");
    expect(await refused(`UPDATE "PackingCartonEntry" SET "closedAt" = now() WHERE "lineRef" = $1`, id("idx"))).toBe("23514"); // closed without a reason
    expect(await refused(`UPDATE "PackingCartonEntry" SET "closedAt" = now(), "closeReason" = 'LOST' WHERE "lineRef" = $1`, id("idx"))).toBe("23514");
  });

  it("closing a carton frees its pairs for any station and keeps them as SHIPPED; the next pair of the station opens a new carton", async () => {
    await addBox(A, "c1", { warehouseUnitId: id("u-c1"), labelCode: id("u-c1-CH01"), boxKey: id("closing"), boxLabel: "Closing" });
    await addBox(A, "c2", { boxKey: id("closing"), boxLabel: "Closing" });
    expect(await addBox(B, "c1", { boxKey: id("closing") })).toMatchObject({ ok: false });
    const closed = await closeCarton(db, { station: A, boxKey: id("closing") });
    expect(closed).toEqual({ available: true, released: 2, closed: true });
    const rows = await db.$queryRawUnsafe<{ closeReason: string; closedAt: Date | null }[]>(`SELECT e."closeReason", e."closedAt" FROM "PackingCartonEntry" e WHERE e."lineRef" IN ($1, $2)`, id("c1"), id("c2"));
    expect(rows.map((r) => r.closeReason)).toEqual(["SHIPPED", "SHIPPED"]);
    expect(rows.every((r) => r.closedAt !== null)).toBe(true);
    // Freed: another station takes the unit, the shelf pair and the label again…
    expect(await addBox(B, "c1", { warehouseUnitId: id("u-c1"), labelCode: id("u-c1-CH01"), boxKey: id("closing"), boxLabel: "Closing" })).toMatchObject({ ok: true });
    // …and the station that closed opens a NEW carton for the same site (the old one is closed).
    expect(await addBox(A, "c3", { boxKey: id("closing"), boxLabel: "Closing" })).toMatchObject({ ok: true });
    const cartons = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCarton" WHERE "boxKey" = $1 AND "createdByStation" = $2`, id("closing"), A.id);
    expect(cartons[0].n).toBe(2);
    expect(await orphans()).toBe(0);
  });

  it("closing only the pairs that left keeps the others open; taking a pair out frees it (REMOVED) by row id or by line", async () => {
    const one = await addBox(A, "p1", { boxKey: id("partial") });
    await addBox(A, "p2", { boxKey: id("partial") });
    const partial = await closeCarton(db, { station: A, boxKey: id("partial"), refs: [{ lineRef: id("p1"), unitIndex: 0 }] });
    expect(partial).toEqual({ available: true, released: 1, closed: false });
    expect(await addBox(B, "p1", { boxKey: id("partial") })).toMatchObject({ ok: true }); // p1 left: free
    expect(await addBox(B, "p2", { boxKey: id("partial") })).toMatchObject({ ok: false }); // p2 is still in A's carton
    const out = await releaseEntries(db, { station: B, refs: [{ lineRef: id("p2"), unitIndex: 0 }], reason: "REMOVED" });
    expect(out).toEqual({ available: true, released: 1 });
    expect(await addBox(B, "p2", { boxKey: id("partial") })).toMatchObject({ ok: true });
    expect(one.ok).toBe(true);
    // A pair that is not there is not an error.
    expect(await releaseEntries(db, { station: A, refs: [{ id: randomUUID() }, { lineRef: id("nope") }], reason: "REMOVED" })).toEqual({ available: true, released: 0 });
  });

  it("an order's parcel (ORDER) is open on one station: another station's pair of it is refused, and the refused pair opens nothing", async () => {
    expect(await addParcel(A, "o1", "o1-l1")).toMatchObject({ ok: true });
    const second = await addParcel(B, "o1", "o1-l2");
    expect(second).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "ORDER", cartonLabel: "#o1", station: A.id, stationLabel: "Poste a" } });
    expect(second.ok === false && second.reason === "CONFLICT" && second.conflict.message).toBe("Cette commande est déjà en cours d'emballage au poste « Poste a ».");
    expect(await addParcel(A, "o1", "o1-l2")).toMatchObject({ ok: true }); // the owner adds its other pair
    // A pair of another order refused for its shelf pair leaves no empty parcel that would hold that order.
    await addParcel(A, "o2", "o2-l1", { unitId: id("u-o2") });
    expect(await addParcel(B, "o3", "o3-l1", { unitId: id("u-o2") })).toMatchObject({ ok: false, conflict: { kind: "UNIT", stationLabel: "Poste a" } });
    const held = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCarton" WHERE "boxKey" = $1 AND "closedAt" IS NULL`, `SHOPIFY:${id("o3")}`);
    expect(held[0].n).toBe(0);
    expect(await addParcel(C, "o3", "o3-l1")).toMatchObject({ ok: true }); // the order is free for anyone
  });

  it("the parcel pair and the carton pair share one shelf pair: it is in one open carton only, whatever the kind", async () => {
    await addBox(A, "k1", { warehouseUnitId: id("u-k1"), boxKey: id("kinds") });
    expect(await addParcel(B, "k-order", "k-l", { unitId: id("u-k1") })).toMatchObject({ ok: false, conflict: { kind: "UNIT", cartonLabel: "Wohlen", stationLabel: "Poste a" } });
    await addParcel(B, "k-order", "k-l", { unitId: id("u-k2") });
    expect(await addBox(A, "k2", { warehouseUnitId: id("u-k2"), boxKey: id("kinds") })).toMatchObject({ ok: false, conflict: { kind: "UNIT", cartonLabel: "#k-order", stationLabel: "Poste b" } });
    const boxes = await listOpenEntries(db, "BOX");
    const parcels = await listOpenEntries(db, "ORDER");
    expect(boxes.available && boxes.entries.every((e) => e.kind === "BOX")).toBe(true);
    expect(parcels.available && parcels.entries.every((e) => e.kind === "ORDER")).toBe(true);
    // Without a kind: both, oldest first.
    const all = await listOpenEntries(db);
    expect(all.available && new Set(all.entries.map((e) => e.kind))).toEqual(new Set(["BOX", "ORDER"]));
    expect(all.available && all.entries.length).toBe((boxes.available ? boxes.entries.length : 0) + (parcels.available ? parcels.entries.length : 0));
  });

  it("closing a parcel by its pairs frees the order for the other station", async () => {
    await addParcel(A, "cl-o", "cl-l1");
    const sent = await closeCarton(db, { station: A, kind: "ORDER", channel: "SHOPIFY", boxKey: `SHOPIFY:${id("cl-o")}`, refs: [{ channel: "SHOPIFY", lineRef: id("cl-l1"), unitIndex: 0 }] });
    expect(sent).toEqual({ available: true, released: 1, closed: true });
    expect(await addParcel(B, "cl-o", "cl-l1")).toMatchObject({ ok: true });
    // Taking the last pair out frees it as well.
    expect(await releaseEntries(db, { station: A, refs: [{ channel: "SHOPIFY", lineRef: id("cl-l1"), unitIndex: 0 }], reason: "REMOVED" })).toEqual({ available: true, released: 1 });
    expect(await addParcel(C, "cl-o", "cl-l1")).toMatchObject({ ok: true });
  });

  it("recognises the real 'table missing' error of the driver (the fallback to the browser copy)", async () => {
    let caught: unknown = null;
    try {
      await db.$queryRawUnsafe(`SELECT 1 FROM "PackingCartonDoesNotExist"`);
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(isMissingTableError(caught)).toBe(true);
    // …and not a constraint error.
    expect(isMissingTableError(await refused(`INSERT INTO "PackingCarton" ("id") VALUES ('x')`).then((c) => new Error(c)))).toBe(false);
  });
});

describe.skipIf(!HAS_DB)("two stations at the same moment — the database decides", () => {
  it("the same unit added by eight stations at once: exactly one wins, the others are told who holds it", async () => {
    const stations = Array.from({ length: 8 }, (_v, i) => station(`race${i}`));
    const results = await Promise.all(stations.map((st) => addBox(st, "race-unit", { boxKey: id("race") })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const winner = results.findIndex((r) => r.ok);
    for (const [i, r] of results.entries()) {
      if (i === winner) continue;
      expect(r).toMatchObject({ ok: false, reason: "CONFLICT", conflict: { kind: "LINE_UNIT", station: stations[winner].id } });
    }
    const n = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCartonEntry" WHERE "lineRef" = $1 AND "closedAt" IS NULL`, id("race-unit"));
    expect(n[0].n).toBe(1);
    // The losers opened no carton that stays open and empty.
    const stray = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "PackingCarton" c WHERE c."boxKey" = $1 AND c."closedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM "PackingCartonEntry" e WHERE e."cartonId" = c."id" AND e."closedAt" IS NULL)`,
      id("race")
    );
    expect(stray[0].n).toBe(0);
  });

  it("the same shelf pair and the same label, on different lines, at once: one carton holds each", async () => {
    const stations = Array.from({ length: 6 }, (_v, i) => station(`pair${i}`));
    const byPair = await Promise.all(stations.map((st, i) => addBox(st, `pair-line-${i}`, { warehouseUnitId: id("u-race"), boxKey: id("race-pair") })));
    expect(byPair.filter((r) => r.ok)).toHaveLength(1);
    const byLabel = await Promise.all(stations.map((st, i) => addBox(st, `label-line-${i}`, { labelCode: id("label-race"), boxKey: id("race-label") })));
    expect(byLabel.filter((r) => r.ok)).toHaveLength(1);
  });

  it("two stations racing for the same ORDER parcel: one owns it, the other is refused, and the parcel holds only the owner's pairs", async () => {
    const stations = Array.from({ length: 4 }, (_v, i) => station(`ord${i}`));
    const results = await Promise.all(stations.flatMap((st, i) => [addParcel(st, "race-order", `ro-${i}-a`), addParcel(st, "race-order", `ro-${i}-b`)]));
    const owners = new Set<string>();
    const open = await listOpenEntries(db, "ORDER");
    for (const e of open.available ? open.entries.filter((x) => x.boxKey === `SHOPIFY:${id("race-order")}`) : []) owners.add(e.station);
    expect(owners.size).toBe(1);
    const owner = [...owners][0];
    // Every refusal names the owner, every success is the owner's.
    for (const [i, r] of results.entries()) {
      const st = stations[Math.floor(i / 2)];
      if (r.ok) expect(st.id).toBe(owner);
      else if (r.reason === "CONFLICT") expect(r.conflict).toMatchObject({ kind: "ORDER", station: owner });
    }
    expect(results.filter((r) => r.ok).length).toBeGreaterThanOrEqual(2); // at least the owner's two pairs
    expect(await openCartons("ORDER")).toBeGreaterThanOrEqual(1);
    const cartons = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCarton" WHERE "boxKey" = $1 AND "closedAt" IS NULL`, `SHOPIFY:${id("race-order")}`);
    expect(cartons[0].n).toBe(1);
  });

  it("two tabs of one station opening the carton of the same site at once: one carton, both pairs in it", async () => {
    const results = await Promise.all([addBox(A, "tab-1", { boxKey: id("tabs") }), addBox(A, "tab-2", { boxKey: id("tabs") }), addBox(A, "tab-3", { boxKey: id("tabs") })]);
    expect(results.every((r) => r.ok)).toBe(true);
    const n = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "PackingCarton" WHERE "boxKey" = $1 AND "createdByStation" = $2 AND "closedAt" IS NULL`, id("tabs"), A.id);
    expect(n[0].n).toBe(1);
  });

  it("a pair taken out at the moment another is added leaves no open pair in a closed carton", async () => {
    for (let round = 0; round < 25; round += 1) {
      const st = station(`mix${round}`);
      const key = id(`mix-${round}`);
      await addBox(st, `mix-${round}-a`, { boxKey: key });
      await Promise.all([addBox(st, `mix-${round}-b`, { boxKey: key }), releaseEntries(db, { station: st, refs: [{ lineRef: id(`mix-${round}-a`), unitIndex: 0 }], reason: "REMOVED" })]);
    }
    expect(await orphans()).toBe(0);
  });

  it("a carton closed at the moment a pair is added to it: the pair is in an open carton, or refused, never lost in a closed one", async () => {
    for (let round = 0; round < 25; round += 1) {
      const st = station(`cls${round}`);
      const key = id(`cls-${round}`);
      await addBox(st, `cls-${round}-a`, { boxKey: key });
      await Promise.all([addBox(st, `cls-${round}-b`, { boxKey: key }), closeCarton(db, { station: st, boxKey: key })]);
    }
    expect(await orphans()).toBe(0);
  });
});

describe.skipIf(!HAS_DB)("the routes and the browser stores of two stations, on the real database", () => {
  const server = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const req = new NextRequest(`http://localhost${url}`, { method, body: init?.body as string | undefined });
    if (url.includes("/close")) return CLOSE(req);
    if (method === "DELETE") return DELETE(req);
    if (method === "POST") return POST(req);
    return GET(req);
  }) as typeof fetch;

  const storage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  const boxStore = (st: { id: string; label: string }) => createPackingStore({ fetch: server, storage: storage(), station: () => st, warn: () => undefined }, boxLane);
  const orderStore = (st: { id: string; label: string }) => createPackingStore({ fetch: server, storage: storage(), station: () => st, warn: () => undefined }, orderLane);
  const pair = (order: string, line: string): OrderEntry =>
    ({
      key: `DECATHLON:${id(line)}:0`,
      parcel: `DECATHLON:${id(order)}`,
      parcelLabel: `D-${order}`,
      at: new Date().toISOString(),
      row: { channel: "DECATHLON", channelLabel: "Decathlon", orderRef: `D-${order}`, orderKey: id(order), lineRef: id(line), key: `DECATHLON:${id(line)}:0`, unitNo: 1 },
      unitId: null,
      box: null,
    }) as unknown as OrderEntry;

  it("a carton pair and a parcel pair of two stations, through the API: 409 across stations, free after the close", async () => {
    const a = boxStore(station("sa"));
    const b = boxStore(station("sb"));
    expect((await a.add(boxEntry("api-1", { boxKey: id("api") }))).ok).toBe(true);
    // (The database holds the other tests' open pairs too: only this test's carton is looked at.)
    const ours = (list: PackingSessionEntry[]) => list.filter((e) => e.boxKey === id("api"));
    const seen = await b.refresh();
    expect(ours(seen.others).map((e) => [e.lineId, e.stationLabel])).toEqual([[id("api-1"), "Poste sa"]]);
    // B had not read it yet: the server says so with a 409.
    const late = boxStore(station("sb"));
    expect(await late.add(boxEntry("api-1", { boxKey: id("api") }))).toMatchObject({ ok: false, reason: "CONFLICT", message: expect.stringContaining("Poste sa") });
    await a.close(a.getSnapshot().mine, id("api"));
    expect(ours((await b.refresh()).others)).toEqual([]);
    expect((await b.add(boxEntry("api-1", { boxKey: id("api") }))).ok).toBe(true);

    const pa = orderStore(station("sa"));
    const pb = orderStore(station("sb"));
    expect((await pa.add(pair("api-o", "api-ol1"))).ok).toBe(true);
    expect(await pb.add(pair("api-o", "api-ol2"))).toMatchObject({ ok: false, message: "Cette commande est déjà en cours d'emballage au poste « Poste sa »." });
    await pa.close(pa.getSnapshot().mine);
    await pb.refresh(); // the desk reads the session before every scan
    expect((await pb.add(pair("api-o", "api-ol2"))).ok).toBe(true);
    // Cleanup of what the stores opened is done by afterAll (stations are named after this run).
  });
});
