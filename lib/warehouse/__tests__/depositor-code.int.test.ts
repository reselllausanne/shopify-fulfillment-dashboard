import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import * as depositorCodes from "../depositorCodes";
import * as partnerView from "../partnerView";
import * as printing from "../printing";
import * as units from "../units";
import { HAS_DB, TEST_URL, admin, closeTestDb, expectCode, makeItem, makePartner, makeReceivingBatch, makeWorld, op, receiveOne, testDb } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

const MIGRATION = readFileSync(path.resolve(__dirname, "../../../prisma/migrations/20261202030000_warehouse_depositor_code/migration.sql"), "utf8");
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const randomBase = () => Array.from({ length: 3 }, () => LETTERS[Math.floor(Math.random() * 26)]).join("");

/** A code nobody holds yet (the database is shared with the other suites and keeps earlier runs): Q + 2 random letters, checked. */
async function freshCode(): Promise<string> {
  for (let i = 0; i < 200; i += 1) {
    const code = `Q${randomBase().slice(0, 2)}`;
    const rows = await testDb().$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehouseDepositorCode" WHERE "code" = ${code}`;
    if (rows[0].n === 0) return code;
  }
  throw new Error("no free test code");
}

async function insertPartner(key: string, name: string): Promise<string> {
  const id = randomUUID();
  // The numeric tail keeps the key unique in the shared database and adds no letter to the code base.
  const unique = `${key}~${Math.floor(Math.random() * 1e12)}`;
  await testDb().$executeRaw`INSERT INTO "Partner" ("id", "key", "name", "active", "updatedAt") VALUES (${id}, ${unique}, ${name}, true, now())`;
  return id;
}
const codeOf = (partnerId: string) => depositorCodes.getDepositorCode(testDb(), partnerId);

async function ownPartner(db: ReturnType<typeof testDb>, name: string) {
  const p = await makePartner(db, name);
  await db.$executeRaw`UPDATE "Partner" SET "key" = ${`DC~${p.id}`} WHERE "id" = ${p.id}`;
  return p;
}

/**
 * A world whose partner is not a throw-away harness partner (key T + 10 hex): the harness releases the codes of those at
 * the end of every file (`closeTestDb`), which must never happen under a test that asserts on its partner's code.
 */
async function codeWorld() {
  const w = await makeWorld();
  await w.db.$executeRaw`UPDATE "Partner" SET "key" = ${`DC~${randomUUID()}`} WHERE "id" = ${w.partner.id}`;
  return w;
}

/**
 * Runs the migration FILE in a scratch schema holding only a minimal "Partner" table: the backfill is then exact whatever
 * the shared database contains (other suites leave partners without code and codes behind). `partners` are created in order.
 */
async function inScratchSchema<T>(partners: { key: string; name: string }[], body: (q: (sql: string, params?: unknown[]) => Promise<any[]>, ids: string[]) => Promise<T>): Promise<T> {
  const schema = `wh_bf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const client = new Client({ connectionString: TEST_URL.replace(/\?schema=public$/, "") });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE "Partner" ("id" TEXT PRIMARY KEY, "key" TEXT NOT NULL UNIQUE, "name" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const ids: string[] = [];
    for (let i = 0; i < partners.length; i += 1) {
      const id = randomUUID();
      ids.push(id);
      await client.query(`INSERT INTO "Partner" ("id", "key", "name", "createdAt") VALUES ($1, $2, $3, now() + ($4 || ' milliseconds')::interval)`, [id, partners[i].key, partners[i].name, String(i)]);
    }
    const q = async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows;
    return await body(q, ids);
  } finally {
    await client.query(`SET search_path TO public; DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await client.end();
  }
}
const runIn = (q: (sql: string) => Promise<any[]>) => q(MIGRATION);
const codesIn = async (q: (sql: string) => Promise<any[]>) => new Map<string, string>((await q(`SELECT "partnerId", "code" FROM "WarehouseDepositorCode"`)).map((r) => [r.partnerId, r.code]));

d("W-52 depositor code — migration backfill (the migration file itself, in a scratch schema)", () => {
  const sample = [
    { key: "TONY", name: "Tony" }, // → TON
    { key: "TONY-2", name: "Tony bis" }, // same letters: TOA
    { key: "ton_3", name: "Tony ter" }, // TOB
    { key: "é1", name: "Zoé Shop" }, // shorter than 3 letters, completed by the name: EZO
    { key: "STXSHOP", name: "Reserved" }, // base STX is reserved: STA
    { key: "NER", name: "Ner" }, // NER is reserved: NEA
    { key: "Q", name: "" }, // QXX
  ];

  it("fills partners without a code, oldest first; SQL and application give the same answers (collisions, accents, short keys, reserved)", async () => {
    await inScratchSchema(sample, async (q, ids) => {
      await runIn(q);
      const codes = await codesIn(q);
      const got = ids.map((id) => codes.get(id));
      expect(got).toEqual(["TON", "TOA", "TOB", "EZO", "STA", "NEA", "QXX"]);
      // the application's rule, fed the codes given before, answers the same
      const taken: string[] = [];
      sample.forEach((p, i) => {
        const code = depositorCodes.suggestDepositorCode(p, taken)!;
        expect(code).toBe(got[i]);
        taken.push(code);
      });
    });
  });

  it("is idempotent, and only fills what is missing", async () => {
    await inScratchSchema(sample.slice(0, 3), async (q, ids) => {
      await runIn(q);
      const first = await codesIn(q);
      await runIn(q);
      expect(await codesIn(q)).toEqual(first);
      // a partner added later gets the next free code; the existing ones never move
      await q(`INSERT INTO "Partner" ("id", "key", "name") VALUES ('late', 'TONYX', 'Late')`);
      await runIn(q);
      const after = await codesIn(q);
      for (const id of ids) expect(after.get(id)).toBe(first.get(id));
      expect(after.get("late")).toBe("TOC");
    });
  });

  it("table guards: format CHECK, unique code, no STX / NER from the backfill", async () => {
    await inScratchSchema(sample, async (q, ids) => {
      await runIn(q);
      const codes = await codesIn(q);
      expect([...codes.values()]).not.toEqual(expect.arrayContaining(["STX"]));
      expect([...codes.values()]).not.toEqual(expect.arrayContaining(["NER"]));
      await expect(q(`UPDATE "WarehouseDepositorCode" SET "code" = 'TON' WHERE "partnerId" = '${ids[1]}'`)).rejects.toThrow(/unique|duplicate/i);
      for (const bad of ["ab1", "ABCD", "ab", "T0N", "tON"]) {
        await expect(q(`UPDATE "WarehouseDepositorCode" SET "code" = '${bad}' WHERE "partnerId" = '${ids[0]}'`)).rejects.toThrow(/check|format/i);
      }
    });
  });

  it("the migration is additive: the real database got its table with the same guards, and Partner is untouched", async () => {
    const cols = await testDb().$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'Partner' AND table_schema = 'public' AND column_name ILIKE '%code%'`;
    expect(cols).toEqual([]);
    const idx = await testDb().$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE tablename = 'WarehouseDepositorCode' AND schemaname = 'public'`;
    expect(idx.map((i) => i.indexdef).join(" ")).toMatch(/UNIQUE INDEX "WarehouseDepositorCode_code_key".*\("?code"?\)/);
    expect(MIGRATION).not.toMatch(/ALTER TABLE "Partner"/);
    expect(MIGRATION).not.toMatch(/DROP|DELETE FROM|TRUNCATE/i);
  });
});

d("W-52 depositor code — assignment and admin edit", () => {
  it("assigns a unique code on first use, concurrently, for partners with the same letters", async () => {
    const base = randomBase();
    const ids = await Promise.all([1, 2, 3, 4].map((i) => insertPartner(`${base}${i}`, `P${i}`)));
    const codes = await Promise.all(ids.map((id) => depositorCodes.ensureDepositorCode(testDb(), id)));
    expect(new Set(codes).size).toBe(4);
    for (const c of codes) expect(c).toMatch(/^[A-Z]{3}$/);
    // stable: asking again returns the same code
    expect(await depositorCodes.ensureDepositorCode(testDb(), ids[0])).toBe(codes[0]);
  });

  it("admin sets a code: validated, uppercased, unique (other partner named), reserved refused, replay idempotent", async () => {
    const db = testDb();
    const p1 = await ownPartner(db, "Tony test");
    const p2 = await ownPartner(db, "Autre déposant");
    const free = await freshCode();
    const opKey = op("code");
    const set = await depositorCodes.setDepositorCode(db, { opKey, partnerId: p1.id, code: free.toLowerCase() }, admin);
    expect(set).toMatchObject({ code: free, previous: null, pairsToReprint: 0 });
    expect(await codeOf(p1.id)).toBe(free);
    const replay = await depositorCodes.setDepositorCode(db, { opKey, partnerId: p1.id, code: free.toLowerCase() }, admin);
    expect(replay.replayed).toBe(true);

    const dup = await expectCode(depositorCodes.setDepositorCode(db, { opKey: op("code"), partnerId: p2.id, code: free }, admin), "CONFLICT");
    expect(dup.message).toMatch(/déjà celui de Tony test/);
    for (const bad of ["AB", "ABCD", "A1B", "É12"]) {
      const err = await expectCode(depositorCodes.setDepositorCode(db, { opKey: op("code"), partnerId: p2.id, code: bad }, admin), "INVALID_INPUT");
      expect(err.message).toMatch(/3 lettres/);
    }
    for (const reserved of ["STX", "ner"]) {
      const err = await expectCode(depositorCodes.setDepositorCode(db, { opKey: op("code"), partnerId: p2.id, code: reserved }, admin), "INVALID_INPUT");
      expect(err.message).toMatch(/réservé/);
    }
    // not for logistics, only for the administrator
    await expectCode(depositorCodes.setDepositorCode(db, { opKey: op("code"), partnerId: p2.id, code: "ZZY" }, { role: "logistics", operatorId: null, stationId: null }), "FORBIDDEN");
    await expectCode(depositorCodes.setDepositorCode(db, { opKey: op("code"), partnerId: randomUUID(), code: "ZZY" }, admin), "NOT_FOUND");
    expect(await codeOf(p2.id)).toBeNull();
  });

  it("changing a code that pairs in stock already carry needs a confirmation (reprint warning)", async () => {
    const w = await codeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    await receiveOne(w, batch.id, item.id);
    const old = (await depositorCodes.ensureDepositorCode(w.db, w.partner.id))!;
    const next = await freshCode();
    const err = await expectCode(depositorCodes.setDepositorCode(w.db, { opKey: op("code"), partnerId: w.partner.id, code: next }, admin), "CONFIRMATION_REQUIRED");
    expect(err.details).toMatchObject({ previous: old, pairsToReprint: 1 });
    expect(await codeOf(w.partner.id)).toBe(old);
    const done = await depositorCodes.setDepositorCode(w.db, { opKey: op("code"), partnerId: w.partner.id, code: next, confirmRelabel: true }, admin);
    expect(done).toMatchObject({ code: next, previous: old, pairsToReprint: 1 });
  });
});

d("W-52 depositor code — on the label (reception, reprint, owner)", () => {
  const jobPayload = async (db: ReturnType<typeof testDb>, unitId: string) =>
    (await db.$queryRaw<{ payload: any }[]>`SELECT "payload" FROM "WarehousePrintJob" WHERE "objectType" = 'UNIT' AND "objectId" = ${unitId} ORDER BY "createdAt" DESC LIMIT 1`)[0]?.payload;

  it("reception prints the depositor's code; the QR text is the registered code, unchanged", async () => {
    const w = await codeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    const code = (await codeOf(w.partner.id))!;
    const payload = await jobPayload(w.db, r.unit.id);
    expect(payload.kind).toBe("PAIR");
    expect(payload.depositorCode).toBe(code);
    expect(payload.code).toBe(r.unit.labelCode);
    expect(payload.code).toMatch(/^[0-9a-f-]{36}-[A-Z0-9]+$/);
  });

  it("reprint resolves the owner NOW: a changed code and a changed owner show on the reprinted label, QR identical", async () => {
    const w = await codeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    const first = await printing.buildPairLabelPayload(w.db, r.unit.id);
    expect(first.depositorCode).toBe(await codeOf(w.partner.id));

    // code changed by the admin (pair in stock: confirmed) → the reprint shows the new one
    const current = (await codeOf(w.partner.id))!;
    const next = await freshCode();
    await depositorCodes.setDepositorCode(w.db, { opKey: op("code"), partnerId: w.partner.id, code: next, confirmRelabel: true }, admin);
    const reprint = await printing.reprintUnitLabel(w.db, { opKey: op("rp"), unitId: r.unit.id, stationId: w.station.id, reason: "étiquette illisible" }, w.ctx);
    expect(reprint.print.status).toBe("QUEUED");
    const reprinted = await jobPayload(w.db, r.unit.id);
    expect(reprinted.depositorCode).toBe(next);
    expect(reprinted.code).toBe(first.code);

    // owner changed to the shop itself → STX (default own code)
    delete process.env.WAREHOUSE_OWN_CODE;
    await units.changeUnitOwner(w.db, { opKey: op("own"), unitId: r.unit.id, ownerKind: "OWN", reason: "dépôt racheté" }, admin);
    expect((await printing.buildPairLabelPayload(w.db, r.unit.id, true)).depositorCode).toBe("STX");
    // owner unknown → no code printed
    await units.changeUnitOwner(w.db, { opKey: op("unk"), unitId: r.unit.id, ownerKind: "UNKNOWN", reason: "à confirmer" }, admin);
    expect((await printing.buildPairLabelPayload(w.db, r.unit.id, true)).depositorCode).toBeNull();
  });

  it("own stock labels carry the own code (STX by default, WAREHOUSE_OWN_CODE overrides)", async () => {
    const w = await codeWorld();
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w, { flow: "OWN_STOCK", ownerKind: "OWN", ownerPartnerId: null });
    delete process.env.WAREHOUSE_OWN_CODE;
    const r = await receiveOne(w, batch.id, item.id);
    expect((await jobPayload(w.db, r.unit.id)).depositorCode).toBe("STX");
    process.env.WAREHOUSE_OWN_CODE = "rls";
    try {
      expect((await printing.buildPairLabelPayload(w.db, r.unit.id)).depositorCode).toBe("RLS");
    } finally {
      delete process.env.WAREHOUSE_OWN_CODE;
    }
  });

  it("the partner reads its own code (read-only summary), nobody else's", async () => {
    const w = await codeWorld();
    const other = await ownPartner(w.db, "Autre");
    const mine = await depositorCodes.ensureDepositorCode(w.db, w.partner.id);
    const summary = await partnerView.getPartnerStockSummary(w.db, w.partner.id);
    expect(summary.depositorCode).toBe(mine);
    const theirs = await partnerView.getPartnerStockSummary(w.db, other.id);
    expect(theirs.depositorCode).toBeNull(); // nothing assigned to it yet: never the code of another partner
  });

  it("batches still accept a partner without any code row (assigned at the first label)", async () => {
    const w = await codeWorld();
    const fresh = await ownPartner(w.db, "Sans code");
    expect(await codeOf(fresh.id)).toBeNull();
    const item = await makeItem(w.db);
    const batch = await batches.createBatch(w.db, { siteId: w.site.id, kind: "RECEIVING", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: fresh.id, receivingLocationId: w.cart.id }, w.ctx);
    const r = await receiveOne(w, batch.id, item.id);
    expect(await codeOf(fresh.id)).toMatch(/^[A-Z]{3}$/);
    expect((await jobPayload(w.db, r.unit.id)).depositorCode).toBe(await codeOf(fresh.id));
  });
});
