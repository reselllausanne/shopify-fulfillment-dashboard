import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as journal from "../journal";
import * as operators from "../operators";
import * as printing from "../printing";
import { HAS_DB, TEST_URL, admin, closeTestDb, count, expectCode, makeItem, makePartner, makeReceivingBatch, makeWorld, op, receiveOne, type World } from "./harness";

/**
 * HTTP-level checks of the two entry points: module flag, staff / partner sessions, roles,
 * operator identification, station credential and partner isolation through direct links.
 */

const d = describe.skipIf(!HAS_DB);
const SECRET = "warehouse-api-test-secret";

let handleStaff: (req: NextRequest, segments: string[]) => Promise<Response>;
let handlePartner: (req: NextRequest, segments: string[]) => Promise<Response>;
let w: World;

const sign = (payload: Record<string, unknown>) =>
  new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));

type CallOpts = { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> };
function request(url: string, opts: CallOpts): NextRequest {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(`http://localhost${url}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}
async function staff(pathAndQuery: string, opts: CallOpts = {}) {
  const res = await handleStaff(request(`/api/warehouse/${pathAndQuery}`, opts), pathAndQuery.split("?")[0].split("/"));
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  return { status: res.status, json: isJson ? ((await res.json()) as any) : null, res };
}
async function partner(pathAndQuery: string, opts: CallOpts = {}) {
  const res = await handlePartner(request(`/api/partners/warehouse/${pathAndQuery}`, opts), pathAndQuery.split("?")[0].split("/"));
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  return { status: res.status, json: isJson ? ((await res.json()) as any) : null, text: isJson ? "" : await res.text(), res };
}

let adminCookie = "";
let logisticsCookie = "";
let savCookie = "";

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.DATABASE_URL = TEST_URL;
  process.env.DIRECT_URL = TEST_URL;
  process.env.JWT_SECRET = SECRET;
  delete process.env.PARTNER_JWT_SECRET;
  const http = await import("../api/http");
  const { staffRoutes } = await import("../api/staff");
  const partnerApi = await import("../api/partner");
  handleStaff = (req, segments) => http.handleStaffRequest(req, segments, staffRoutes);
  handlePartner = partnerApi.handlePartnerRequest;
  adminCookie = `auth_token=${await sign({ role: "admin" })}`;
  logisticsCookie = `auth_token=${await sign({ role: "logistics" })}`;
  savCookie = `auth_token=${await sign({ role: "sav" })}`;
  w = await makeWorld();
});
afterAll(closeTestDb);

d("staff API — access rules", () => {
  it("module flag off: every route answers 404 MODULE_DISABLED, even with a valid session", async () => {
    process.env.WAREHOUSE_MODULE_ENABLED = "false";
    try {
      const a = await staff("config", { cookie: adminCookie });
      expect(a.status).toBe(404);
      expect(a.json.error.code).toBe("MODULE_DISABLED");
      const b = await staff(`batches/${"x".repeat(8)}/receive`, { method: "POST", cookie: adminCookie, body: {} });
      expect(b.status).toBe(404);
      const p = await partner("summary", { cookie: `partner_auth=${await sign({ partnerId: w.partner.id, partnerKey: w.partner.key })}` });
      expect(p.status).toBe(404);
    } finally {
      process.env.WAREHOUSE_MODULE_ENABLED = "true";
    }
  });

  it("needs a staff session; the SAV role and a partner cookie are not staff", async () => {
    expect((await staff("config")).status).toBe(401);
    expect((await staff("config", { cookie: "auth_token=garbage" })).status).toBe(401);
    expect((await staff("config", { cookie: savCookie })).status).toBe(401);
    const partnerCookie = `partner_auth=${await sign({ partnerId: w.partner.id, partnerKey: w.partner.key })}`;
    expect((await staff("units", { cookie: partnerCookie })).status).toBe(401);
    const ok = await staff("config", { cookie: logisticsCookie });
    expect(ok.status).toBe(200);
    expect(ok.json.data.role).toBe("logistics");
    expect(ok.json.data.flags.outboundConnectors).toBe("none");
    expect(ok.res.headers.get("cache-control")).toBe("no-store");
  });

  it("configuration and sensitive corrections are admin-only", async () => {
    const denied = [
      staff("sites", { method: "POST", cookie: logisticsCookie, body: { code: "ZZ77", name: "x", countryCode: "CH" } }),
      staff("locations/generate", { method: "POST", cookie: logisticsCookie, body: { siteId: w.site.id } }),
      staff("stations", { method: "POST", cookie: logisticsCookie, body: { siteId: w.site.id, name: "x" } }),
      staff(`stations/${w.station.id}/pair`, { method: "POST", cookie: logisticsCookie, body: {} }),
      staff("printers", { method: "POST", cookie: logisticsCookie, body: {} }),
      staff("operators", { method: "POST", cookie: logisticsCookie, body: { name: "x" } }),
      staff(`partners/${w.partner.id}/agreements`, { method: "POST", cookie: logisticsCookie, body: { saleAllowed: true } }),
      staff(`partners/${w.partner.id}/code`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("code"), code: "ZZZ" } }),
      staff("prices/unit", { method: "POST", cookie: logisticsCookie, body: {} }),
      staff("journal/reconcile", { method: "POST", cookie: logisticsCookie, body: {} }),
    ];
    for (const r of await Promise.all(denied)) {
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe("FORBIDDEN");
    }
  });

  it("W-52 depositor code over HTTP: listed with the partner, suggested, set by the admin, refused when taken", async () => {
    const mine = await makePartner(w.db, "Code HTTP");
    const other = await makePartner(w.db, "Code HTTP 2");
    // not a throw-away harness key: the harness releases the codes of those at the end of each file
    for (const p of [mine, other]) await w.db.$executeRaw`UPDATE "Partner" SET "key" = ${`DC~${p.id}`} WHERE "id" = ${p.id}`;
    const info = await staff(`partners/${mine.id}/code`, { cookie: logisticsCookie });
    expect(info.status).toBe(200);
    expect(info.json.data.suggestion).toMatch(/^[A-Z]{3}$/);
    expect(info.json.data.reserved).toEqual(expect.arrayContaining(["STX", "NER"]));
    let free = "";
    for (let i = 0; i < 200 && !free; i += 1) {
      const c = `Q${String.fromCharCode(65 + Math.floor(Math.random() * 26))}${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
      const rows = await w.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "WarehouseDepositorCode" WHERE "code" = ${c}`;
      if (rows[0].n === 0) free = c;
    }
    const set = await staff(`partners/${mine.id}/code`, { method: "POST", cookie: adminCookie, body: { opKey: op("code"), code: free.toLowerCase() } });
    expect(set.status).toBe(200);
    expect(set.json.data.code).toBe(free);
    const list = await staff("partners", { cookie: logisticsCookie });
    expect(list.json.data.find((p: any) => p.id === mine.id).depositorCode).toBe(free);
    const dup = await staff(`partners/${other.id}/code`, { method: "POST", cookie: adminCookie, body: { opKey: op("code"), code: free } });
    expect(dup.status).toBe(409);
    expect(dup.json.error.message).toMatch(/Code HTTP/);
    const bad = await staff(`partners/${other.id}/code`, { method: "POST", cookie: adminCookie, body: { opKey: op("code"), code: "T0N" } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/3 lettres/);
  });

  it("'Tous formats' on levels (bulk, admin only) works over HTTP and the label of the level keeps its address", async () => {
    const ids = w.levels.slice(0, 2).map((l) => l.id);
    const denied = await staff("locations/format", { method: "POST", cookie: logisticsCookie, body: { ids, sizeProfile: "ANY" } });
    expect(denied.status).toBe(403);
    const done = await staff("locations/format", { method: "POST", cookie: adminCookie, body: { ids, sizeProfile: "ANY" } });
    expect(done.status).toBe(200);
    expect(done.json.data.updated).toBe(2);
    const rows = await w.db.$queryRaw<{ sizeProfile: string }[]>`SELECT "sizeProfile" FROM "WarehouseLocation" WHERE "id" = ANY(${ids}::text[])`;
    expect(rows.map((r) => r.sizeProfile)).toEqual(["ANY", "ANY"]);
    const bad = await staff("locations/format", { method: "POST", cookie: adminCookie, body: { ids, sizeProfile: "HUGE" } });
    expect(bad.status).toBe(400);
  });

  it("write stop switch: gestures answer 503, reads and scans keep working", async () => {
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    process.env.WAREHOUSE_WRITES_ENABLED = "false";
    try {
      const refused = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: item.id } });
      expect(refused.status).toBe(503);
      expect(refused.json.error.code).toBe("WRITES_DISABLED");
      const move = await staff(`units/${r.unit.id}/relocate`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("mv"), toLocationId: w.levels[0].id } });
      expect(move.status).toBe(503);
      const scan = await staff(`scan?code=${encodeURIComponent(r.unit.labelCode)}`, { cookie: logisticsCookie });
      expect(scan.status).toBe(200);
      expect(scan.json.data.unit.id).toBe(r.unit.id);
      expect((await staff(`units?siteId=${w.site.id}`, { cookie: logisticsCookie })).status).toBe(200);
      const cfg = await staff("config", { cookie: logisticsCookie });
      expect(cfg.json.data.flags.writesEnabled).toBe(false);
      const cookie = `partner_auth=${await sign({ partnerId: w.partner.id, partnerKey: w.partner.key })}`;
      expect((await partner("summary", { cookie })).status).toBe(200);
      expect((await partner("requests", { method: "POST", cookie, body: { type: "OTHER", message: "Question pendant l'arrêt" } })).status).toBe(503);
    } finally {
      delete process.env.WAREHOUSE_WRITES_ENABLED;
    }
    // Nothing was written while stopped.
    const detail = await staff(`units/${r.unit.id}`, { cookie: logisticsCookie });
    expect(detail.json.data.unit.currentLocationId).toBe(w.cart.id);
  });

  it("pilot perimeter: stock only enters on the listed sites; existing pairs stay readable", async () => {
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    process.env.WAREHOUSE_PILOT_SITES = "ZZ00";
    try {
      const newBatch = await staff("batches", {
        method: "POST",
        cookie: logisticsCookie,
        body: { siteId: w.site.id, kind: "RECEIVING", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, receivingLocationId: w.cart.id },
      });
      expect(newBatch.status).toBe(403);
      expect(newBatch.json.error.code).toBe("SITE_NOT_IN_PILOT");
      const rcv = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: item.id } });
      expect(rcv.status).toBe(403);
      expect((await staff(`scan?code=${encodeURIComponent(r.unit.labelCode)}`, { cookie: logisticsCookie })).status).toBe(200);
    } finally {
      delete process.env.WAREHOUSE_PILOT_SITES;
    }
    process.env.WAREHOUSE_PILOT_SITES = `ZZ00, ${w.site.code.toLowerCase()}`;
    try {
      const rcv = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: item.id } });
      expect(rcv.status).toBe(200);
    } finally {
      delete process.env.WAREHOUSE_PILOT_SITES;
    }
  });

  it("unknown route and malformed JSON are clean errors", async () => {
    expect((await staff("nope/nope", { cookie: adminCookie })).status).toBe(404);
    const bad = await handleStaff(
      new NextRequest("http://localhost/api/warehouse/exceptions", { method: "POST", headers: { cookie: adminCookie, "content-type": "application/json" }, body: "{not json" }),
      ["exceptions"]
    );
    expect(bad.status).toBe(400);
  });

  it("a physical gesture needs a named operator once operators exist; a deactivated operator is refused at once", async () => {
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const http = await import("../api/http");
    // Operators are global to the database: start from none active, and leave none active behind
    // (plain SQL: the service itself refuses to switch the last one off).
    const noActiveOperator = async () => {
      await w.db.$executeRaw`UPDATE "WarehouseOperator" SET "active" = false WHERE "active" = true`;
      http.resetOperatorCache();
    };
    await noActiveOperator();
    try {
    const operator = await operators.createOperator(w.db, { name: "Camille", code: `C${Math.random().toString(36).slice(2, 9)}`, pin: "4821" });
    http.resetOperatorCache();
    const body = { opKey: op("rcv"), itemId: item.id };
    const anonymous = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body });
    expect(anonymous.status).toBe(401);
    expect(anonymous.json.error.details.operatorRequired).toBe(true);

    const wrongPin = await staff("operators/login", { method: "POST", cookie: logisticsCookie, body: { operatorId: operator.id, pin: "0000" } });
    expect(wrongPin.status).toBe(401);
    const login = await staff("operators/login", { method: "POST", cookie: logisticsCookie, body: { operatorId: operator.id, pin: "4821" } });
    expect(login.status).toBe(200);
    const token = login.json.data.token as string;
    expect(JSON.stringify(login.json)).not.toContain("pinHash");

    const done = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body, headers: { "x-warehouse-operator": token } });
    expect(done.status).toBe(200);
    expect(done.json.data.unit.labelCode).toMatch(new RegExp(`-${w.site.code}$`));
    // Same key again → replay, not a second pair.
    const replay = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body, headers: { "x-warehouse-operator": token } });
    expect(replay.json.data.replayed).toBe(true);
    expect(replay.json.data.unit.id).toBe(done.json.data.unit.id);
    const detail = await staff(`units/${done.json.data.unit.id}`, { cookie: logisticsCookie });
    expect(detail.json.data.movements[0].operatorName).toBe("Camille");
    expect(detail.json.data.movements.length).toBe(1);

    // A short PIN cannot be guessed by trying: five wrong codes lock the operator, even for the right code.
    operators.resetPinThrottle();
    const t0 = Date.now();
    for (let i = 0; i < operators.PIN_MAX_FAILURES; i += 1) {
      expect(await operators.verifyOperator(w.db, { operatorId: operator.id, pin: `99${i}0` }, t0)).toBeNull();
    }
    const locked = await staff("operators/login", { method: "POST", cookie: logisticsCookie, body: { operatorId: operator.id, pin: "4821" } });
    expect(locked.status).toBe(429);
    expect(locked.json.error.details).toMatchObject({ pinLocked: true });
    expect(locked.json.error.details.retryAfterSeconds).toBeGreaterThan(0);
    // The token already issued keeps working: the lock is on guessing, not on the person scanning.
    const whileLocked = await staff(`units/${done.json.data.unit.id}`, { cookie: logisticsCookie, headers: { "x-warehouse-operator": token } });
    expect(whileLocked.status).toBe(200);
    // After the delay the right code works again and clears the count.
    expect((await operators.verifyOperator(w.db, { operatorId: operator.id, pin: "4821" }, t0 + operators.PIN_LOCK_MS + 1))?.id).toBe(operator.id);
    // An administrator who sets a new PIN lifts the lock at once.
    for (let i = 0; i < operators.PIN_MAX_FAILURES; i += 1) await operators.verifyOperator(w.db, { operatorId: operator.id, pin: "0000" });
    expect((await staff("operators/login", { method: "POST", cookie: logisticsCookie, body: { operatorId: operator.id, pin: "4821" } })).status).toBe(429);
    await operators.updateOperator(w.db, operator.id, { pin: "4821" });
    expect((await staff("operators/login", { method: "POST", cookie: logisticsCookie, body: { operatorId: operator.id, pin: "4821" } })).status).toBe(200);

    // C16: the last active operator cannot be switched off — anonymous gestures never come back by accident.
    await expectCode(operators.updateOperator(w.db, operator.id, { active: false }), "CONFLICT");
    expect((await operators.listOperators(w.db, { activeOnly: true })).map((o) => o.id)).toEqual([operator.id]);

    // With a colleague active, Camille can leave: her token names nobody any more and she cannot log in again.
    await operators.createOperator(w.db, { name: "Noé", code: `N${Math.random().toString(36).slice(2, 9)}` });
    await operators.updateOperator(w.db, operator.id, { active: false });
    http.resetOperatorCache();
    const after = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: item.id }, headers: { "x-warehouse-operator": token } });
    expect(after.status).toBe(401);
    expect(after.json.error.details.operatorRequired).toBe(true);
    const relogin = await staff("operators/login", { method: "POST", cookie: logisticsCookie, body: { operatorId: operator.id, pin: "4821" } });
    expect(relogin.status).toBe(401);
    } finally {
      await noActiveOperator();
    }
  });

  it("irreversible or structural gestures need the admin role on the server, not only a hidden button", async () => {
    const world = await makeWorld();
    const level = world.levels[0];

    // Blocking is a floor gesture; retiring a level cannot be undone.
    const block = await staff(`locations/${level.id}/status`, { method: "POST", cookie: logisticsCookie, body: { status: "BLOCKED", reason: "Étagère abîmée" } });
    expect(block.status).toBe(200);
    const retire = await staff(`locations/${level.id}/status`, { method: "POST", cookie: logisticsCookie, body: { status: "RETIRED", reason: "Étagère démontée" } });
    expect(retire.status).toBe(403);
    expect((await staff(`locations/${level.id}`, { cookie: logisticsCookie })).json.data.location.status).toBe("BLOCKED");
    const retired = await staff(`locations/${level.id}/status`, { method: "POST", cookie: adminCookie, body: { status: "RETIRED", reason: "Étagère démontée" } });
    expect(retired.status).toBe(200);

    // A file of addresses previewed by an admin cannot be applied by a logistics session.
    const preview = await staff("imports/preview", {
      method: "POST",
      cookie: adminCookie,
      body: { kind: "LOCATIONS", targetId: world.site.id, filename: "racks.csv", csv: "secteur,rangée,rack,niveau,capacité\nK,1,1,1,8\n" },
    });
    expect(preview.status).toBe(200);
    const importId = preview.json.data.id as string;
    const before = await count(world.db, `"WarehouseLocation" WHERE "siteId" = $1`, world.site.id);
    const refused = await staff(`imports/${importId}/apply`, { method: "POST", cookie: logisticsCookie, body: {} });
    expect(refused.status).toBe(403);
    expect(await count(world.db, `"WarehouseLocation" WHERE "siteId" = $1`, world.site.id)).toBe(before);
    const applied = await staff(`imports/${importId}/apply`, { method: "POST", cookie: adminCookie, body: {} });
    expect(applied.status).toBe(200);
    expect(applied.json.data.appliedRows).toBe(1);

    // C14: a logistics session cannot name a station this browser is not paired with. (The test
    // world routes no printer for level labels: "NO_ROUTE" means the station was recognised.)
    const target = world.levels[1].id;
    const labels = (cookie: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
      staff("locations/print-labels", { method: "POST", cookie, body: { opKey: op("lbl"), locationIds: [target], ...body }, headers });
    const named = await labels(logisticsCookie, { stationId: world.station.id });
    expect(named.status).toBe(200);
    expect(named.json.data.jobs[0]).toMatchObject({ status: "NOT_QUEUED", reason: "NO_STATION" });
    const { credential } = await printing.pairStation(world.db, world.station.id);
    const paired = await labels(logisticsCookie, {}, { "x-warehouse-station": credential });
    expect(paired.json.data.jobs[0]).toMatchObject({ status: "NOT_QUEUED", reason: "NO_ROUTE" });
    // The office (admin) may still send a batch of level labels to a desk it names.
    const office = await labels(adminCookie, { stationId: world.station.id });
    expect(office.json.data.jobs[0]).toMatchObject({ status: "NOT_QUEUED", reason: "NO_ROUTE" });
  });

  it("the stock export follows every filter of the list it is launched from", async () => {
    const world = await makeWorld();
    const [a, b] = [await makeItem(world.db), await makeItem(world.db)];
    const batch = await makeReceivingBatch(world);
    const ua = await receiveOne(world, batch.id, a.id);
    const ub = await receiveOne(world, batch.id, b.id);
    const lines = async (query: string) => {
      const res = await handleStaff(request(`/api/warehouse/units/export?${query}`, { cookie: logisticsCookie }), ["units", "export"]);
      expect(res.status).toBe(200);
      return (await res.text()).replace(/^\uFEFF/, "").trim().split(/\r?\n/).slice(1);
    };
    expect(await lines(`siteId=${world.site.id}`)).toHaveLength(2);
    const onlyA = await lines(`siteId=${world.site.id}&itemId=${a.id}`);
    expect(onlyA).toHaveLength(1);
    expect(onlyA[0]).toContain(ua.unit.labelCode);
    expect(onlyA[0]).not.toContain(ub.unit.labelCode);
    expect(await lines(`siteId=${world.site.id}&batchId=${batch.id}`)).toHaveLength(2);
    expect(await lines(`siteId=${world.site.id}&locationId=${world.levels[0].id}`)).toHaveLength(0);
    expect(await lines(`siteId=${world.site.id}&qcState=QUARANTINE`)).toHaveLength(0);
    // The screen list with the same filter agrees.
    const list = await staff(`units?siteId=${world.site.id}&itemId=${a.id}`, { cookie: logisticsCookie });
    expect(list.json.data.items.map((u: any) => u.id)).toEqual([ua.unit.id]);
  });

  it("agent/claim prints CUPS jobs on the server and only hands out QZ jobs when the agent has QZ up", async () => {
    const world = await makeWorld();
    const { credential } = await printing.pairStation(world.db, world.station.id);
    const headers = { "x-warehouse-station": credential };
    const cups = await printing.createPrinter(world.db, { siteId: world.site.id, name: "Inateck CUPS", adapter: "CUPS_LOCAL", systemName: "Inateck_PR40", mediaWidthMm: 50, mediaHeightMm: 30 });
    const cupsOut = await printing.enqueueTestPrint(world.db, { opKey: op("tp"), stationId: world.station.id, printerId: cups.id }, world.ctx);
    const qzOut = await printing.enqueueTestPrint(world.db, { opKey: op("tp"), stationId: world.station.id, printerId: world.printer.id }, world.ctx);
    if (cupsOut.status !== "QUEUED" || qzOut.status !== "QUEUED") throw new Error("not queued");

    const sent: string[] = [];
    printing.setLocalPrintSender(async ({ queue }) => void sent.push(queue));
    try {
      // No QZ on the desk: the CUPS job is printed by the server, the QZ job stays queued and is announced.
      const noQz = await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: { qz: false }, headers });
      expect(noQz.status).toBe(200);
      expect(noQz.json.data).toMatchObject({ job: null, local: { sent: 1, failed: 0 }, qzWaiting: true });
      expect(sent).toEqual(["Inateck_PR40"]);
      expect((await printing.getPrintJob(world.db, cupsOut.jobId)).status).toBe("SENT");
      expect((await printing.getPrintJob(world.db, qzOut.jobId)).status).toBe("QUEUED");

      // QZ up: the same call hands the QZ job out, and prints nothing else locally.
      const withQz = await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: { qz: true }, headers });
      expect(withQz.json.data.job.id).toBe(qzOut.jobId);
      expect(withQz.json.data).toMatchObject({ local: { sent: 0, failed: 0 }, qzWaiting: false });
      expect(sent).toHaveLength(1);
    } finally {
      printing.setLocalPrintSender(null);
    }
  });

  it("the print agent must prove its station; it only gets and reports its own jobs", async () => {
    const world = await makeWorld();
    const item = await makeItem(world.db);
    const batch = await makeReceivingBatch(world);
    await receiveOne(world, batch.id, item.id, world.ctx);
    const forOther = await receiveOne(world, batch.id, item.id, world.ctx2);
    const { credential } = await printing.pairStation(world.db, world.station.id);

    expect((await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: {} })).status).toBe(401);
    expect((await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: {}, headers: { "x-warehouse-station": `${world.station.id}.bad` } })).status).toBe(401);
    // The station credential alone (no staff session) is not enough either.
    expect((await staff("agent/claim", { method: "POST", body: {}, headers: { "x-warehouse-station": credential } })).status).toBe(401);

    const claim = await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: {}, headers: { "x-warehouse-station": credential } });
    expect(claim.status).toBe(200);
    const job = claim.json.data.job;
    expect(job.stationId).toBe(world.station.id);
    expect(Buffer.from(job.pdfBase64, "base64").toString("latin1").startsWith("%PDF-")).toBe(true);
    expect(job.printer.systemName).toBe("ZD421-test");
    const none = await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: {}, headers: { "x-warehouse-station": credential } });
    expect(none.json.data.job).toBeNull();

    const otherJob = (await printing.listPrintJobs(world.db, { objectId: forOther.unit.id }))[0];
    const foreign = await staff("agent/report", { method: "POST", cookie: logisticsCookie, body: { jobId: otherJob.id, claimToken: "x", outcome: "SENT" }, headers: { "x-warehouse-station": credential } });
    expect(foreign.status).toBe(404);
    const sent = await staff("agent/report", { method: "POST", cookie: logisticsCookie, body: { jobId: job.id, claimToken: job.claimToken, outcome: "SENT" }, headers: { "x-warehouse-station": credential } });
    expect(sent.json.data.status).toBe("SENT");
  });

  it("issuance journal: exported off-database, replay-safe, and every code is already known on reconcile", async () => {
    const world = await makeWorld();
    const item = await makeItem(world.db);
    const batch = await makeReceivingBatch(world);
    const made = [await receiveOne(world, batch.id, item.id), await receiveOne(world, batch.id, item.id)];
    const dir = mkdtempSync(path.join(tmpdir(), "wh-journal-"));
    let exported = 0;
    for (let i = 0; i < 50; i += 1) {
      const res = await journal.exportLabelJournal(world.db, { dir, limit: 5000 });
      exported += res.exported;
      if (res.pending === 0) break;
    }
    expect(exported).toBeGreaterThanOrEqual(2);
    // A second export never writes a line again (other test files may add their own pending lines meanwhile).
    await journal.exportLabelJournal(world.db, { dir });
    const files = readdirSync(dir);
    expect(files.every((f) => /^label-journal-\d{4}-\d{2}\.jsonl$/.test(f))).toBe(true);
    const text = files.map((f) => readFileSync(path.join(dir, f), "utf8")).join("");
    for (const m of made) expect(text.split(m.unit.labelCode).length - 1).toBe(1);
    // No customer data, token or location code leaks into the journal file.
    expect(text).not.toMatch(/token|password|email/i);

    const entries = await journal.readJournalDir(dir);
    const mine = entries.filter((e) => made.some((m) => m.unit.labelCode === e.code));
    expect(mine.length).toBe(2);
    const report = await journal.reconcileJournal(world.db, mine);
    expect(report).toMatchObject({ entries: 2, alreadyKnown: 2, restored: 0, conflicts: [] });
    // A tampered entry (code not matching its unit) is reported, nothing is written.
    const bad = await journal.reconcileJournal(world.db, [{ ...mine[0], unitId: mine[1].unitId }]);
    expect(bad.conflicts.length).toBe(1);
  });

  it("issuance journal: the code reaches the independent sink with the gesture; with enforcement a label waits for it", async () => {
    const world = await makeWorld();
    const item = await makeItem(world.db);
    const batch = await makeReceivingBatch(world);
    const { credential } = await printing.pairStation(world.db, world.station.id);
    const station = { "x-warehouse-station": credential };
    const receive = () => staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: item.id }, headers: station });
    const claim = async () => (await staff("agent/claim", { method: "POST", cookie: logisticsCookie, body: {}, headers: station })).json.data.job;
    const dir = mkdtempSync(path.join(tmpdir(), "wh-journal-api-"));
    const journalText = () => readdirSync(dir).map((f) => readFileSync(path.join(dir, f), "utf8")).join("");
    process.env.WAREHOUSE_LABEL_JOURNAL_ENFORCE = "true";
    try {
      // Sink not configured: the pair exists, its label is held back rather than printed unprotected.
      delete process.env.WAREHOUSE_LABEL_JOURNAL_DIR;
      const unprotected = await receive();
      expect(unprotected.status).toBe(200);
      expect(await claim()).toBeNull();

      // Sink configured: the next claim pushes the backlog, then the held label prints.
      process.env.WAREHOUSE_LABEL_JOURNAL_DIR = dir;
      const first = await claim();
      expect(first.objectId).toBe(unprotected.json.data.unit.id);
      expect(journalText()).toContain(unprotected.json.data.unit.labelCode);

      // Normal case: the line is on the sink before the gesture answers — no manual export.
      const made = await receive();
      expect(made.status).toBe(200);
      const line = journalText().split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.code === made.json.data.unit.labelCode);
      expect(line).toMatchObject({ unitId: made.json.data.unit.id, issuingSiteCode: world.site.code, format: "UUID_SITE_V1" });
      expect((await claim()).objectId).toBe(made.json.data.unit.id);

      // Sink unreachable: the gesture still succeeds (the pair is real), the label waits.
      const blocker = path.join(mkdtempSync(path.join(tmpdir(), "wh-journal-off-")), "not-a-directory");
      writeFileSync(blocker, "");
      process.env.WAREHOUSE_LABEL_JOURNAL_DIR = path.join(blocker, "sink");
      const offline = await receive();
      expect(offline.status).toBe(200);
      expect(await claim()).toBeNull();
      process.env.WAREHOUSE_LABEL_JOURNAL_DIR = dir;
      expect((await claim()).objectId).toBe(offline.json.data.unit.id);
    } finally {
      delete process.env.WAREHOUSE_LABEL_JOURNAL_ENFORCE;
      delete process.env.WAREHOUSE_LABEL_JOURNAL_DIR;
    }
  });

  it("C01: with enforcement, the fallback PDF and the manual print cannot bypass the issuance journal", async () => {
    const world = await makeWorld({ routePrinter: false });
    const pdfPrinter = await printing.createPrinter(world.db, { siteId: world.site.id, name: "PDF secours", adapter: "PDF_MANUAL", mediaWidthMm: 50, mediaHeightMm: 30, supportedKinds: ["PAIR"] });
    await printing.setStationRoute(world.db, { stationId: world.station.id, labelKind: "PAIR", printerId: pdfPrinter.id });
    const item = await makeItem(world.db);
    const batch = await makeReceivingBatch(world);
    const dir = mkdtempSync(path.join(tmpdir(), "wh-journal-c01-"));
    process.env.WAREHOUSE_LABEL_JOURNAL_ENFORCE = "true";
    delete process.env.WAREHOUSE_LABEL_JOURNAL_DIR;
    try {
      const r = await receiveOne(world, batch.id, item.id);
      const job = (await printing.listPrintJobs(world.db, { objectId: r.unit.id }))[0];
      const label = () => staff(`units/${r.unit.id}/label`, { cookie: adminCookie });
      const jobLabel = () => staff(`print-jobs/${job.id}/label`, { cookie: adminCookie });
      const manual = () => staff(`print-jobs/${job.id}/action`, { method: "POST", cookie: adminCookie, body: { action: "MANUAL_SENT" } });

      for (const refused of [await label(), await jobLabel(), await manual()]) {
        expect(refused.status).toBe(409);
        expect(refused.json.error.code).toBe("JOURNAL_NOT_EXPORTED");
      }
      expect((await printing.getPrintJob(world.db, job.id)).status).toBe("QUEUED");

      // Sink back: the PDF route pushes the backlog itself, then serves the label.
      process.env.WAREHOUSE_LABEL_JOURNAL_DIR = dir;
      const served = await label();
      expect(served.status).toBe(200);
      expect(served.res.headers.get("content-type")).toBe("application/pdf");
      expect(readdirSync(dir).map((f) => readFileSync(path.join(dir, f), "utf8")).join("")).toContain(r.unit.labelCode);
      expect((await jobLabel()).status).toBe(200);
      const sent = await manual();
      expect(sent.status).toBe(200);
      expect(sent.json.data.status).toBe("SENT");
    } finally {
      delete process.env.WAREHOUSE_LABEL_JOURNAL_ENFORCE;
      delete process.env.WAREHOUSE_LABEL_JOURNAL_DIR;
    }
  });

  it("C10: a claimed job gone silent turns UNCERTAIN from the supervision screens, without any print agent open", async () => {
    const world = await makeWorld();
    const item = await makeItem(world.db);
    const batch = await makeReceivingBatch(world);
    const r = await receiveOne(world, batch.id, item.id);
    const job = (await printing.claimNextPrintJob(world.db, { stationId: world.station.id }))!;
    await world.db.$executeRawUnsafe(`UPDATE "WarehousePrintJob" SET "timeoutAt" = now() - interval '1 second' WHERE "id" = $1`, job.id);
    const listed = await staff(`print-jobs?objectId=${r.unit.id}`, { cookie: logisticsCookie });
    expect(listed.status).toBe(200);
    expect(listed.json.data[0]).toMatchObject({ id: job.id, status: "UNCERTAIN" });
    const overview = await staff(`overview?site=${world.site.id}`, { cookie: logisticsCookie });
    expect(overview.json.data.alerts.map((a: any) => a.code)).toContain("PRINT_UNCERTAIN");
    // Still never resent on its own.
    expect(await printing.claimNextPrintJob(world.db, { stationId: world.station.id })).toBeNull();
  });

  it("W-51 over HTTP: « Lier un autre GTIN » links, shows on the pair detail, refuses a code bound elsewhere (409 with the owner)", async () => {
    const world = await makeWorld();
    const first = await makeItem(world.db, { name: "Modèle A", sizeLabel: "41" });
    const second = await makeItem(world.db, { name: "Modèle B", sizeLabel: "43" });
    const batch = await makeReceivingBatch(world);
    const received = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: second.id, print: false } });
    expect(received.status).toBe(200);
    const unitId = received.json.data.unit.id as string;
    const { randomGtin } = await import("./harness");
    const g = randomGtin();
    const body = { opKey: op("lg"), gtin: g };
    const ok = await staff(`items/${second.id}/gtin`, { method: "POST", cookie: logisticsCookie, body });
    expect(ok.status).toBe(200);
    expect(ok.json.data).toMatchObject({ linked: true, gtin: g });
    expect((await staff(`items/${second.id}/gtin`, { method: "POST", cookie: logisticsCookie, body })).json.data.replayed).toBe(true);
    const scan = await staff(`items/gtin?gtin=${g}`, { cookie: logisticsCookie });
    expect(scan.json.data).toMatchObject({ status: "ITEM", item: { id: second.id } });
    const detail = await staff(`units/${unitId}`, { cookie: logisticsCookie });
    expect(detail.json.data.itemGtins.map((x: any) => x.gtin)).toEqual([second.gtin, g]);
    expect(detail.json.data.itemGtins[0].primary).toBe(true);
    const bound = await staff(`items/${second.id}/gtin`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("lg"), gtin: first.gtin } });
    expect(bound.status).toBe(409);
    expect(bound.json.error).toMatchObject({ code: "GTIN_BOUND_ELSEWHERE", details: { ownerItemId: first.id, ownerItemName: "Modèle A" } });
    expect((await staff(`items/${second.id}/gtins`, { cookie: logisticsCookie })).json.data).toHaveLength(2);
  });

  it("M2 gestures over HTTP: confirm an article (admin), duplicate label, box format on receive and on putaway", async () => {
    const world = await makeWorld();
    const items = await import("../items");
    const locations = await import("../locations");
    const { item: provisional } = await items.createItem(world.db, { name: "À identifier", provisional: true, catalogSource: "MANUAL" });
    const batch = await makeReceivingBatch(world);

    const received = await staff(`batches/${batch.id}/receive`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("rcv"), itemId: provisional.id, boxProfile: "LARGE", print: false } });
    expect(received.status).toBe(200);
    const unit = received.json.data.unit;
    expect(unit.boxProfile).toBe("LARGE");

    const confirmBody = { opKey: op("cf"), name: "Modèle confirmé", sizeLabel: "44", note: "Lu sur la languette" };
    const denied = await staff(`items/${provisional.id}/confirm`, { method: "POST", cookie: logisticsCookie, body: confirmBody });
    expect(denied.status).toBe(403);
    const noProof = await staff(`items/${provisional.id}/confirm`, { method: "POST", cookie: adminCookie, body: { opKey: op("cf"), name: "x" } });
    expect(noProof.status).toBe(400);
    const confirmed = await staff(`items/${provisional.id}/confirm`, { method: "POST", cookie: adminCookie, body: confirmBody });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.data.item.status).toBe("ACTIVE");

    await locations.updateLocation(world.db, world.levels[0].id, { sizeProfile: "STANDARD" });
    const put = (extra: Record<string, unknown>) =>
      staff("putaway/confirm", { method: "POST", cookie: logisticsCookie, body: { opKey: op("put"), unitId: unit.id, locationId: world.levels[0].id, acceptMismatch: true, ...extra } });
    const mismatch = await put({});
    expect(mismatch.status).toBe(409);
    expect(mismatch.json.error).toMatchObject({ code: "SIZE_PROFILE_MISMATCH", details: { confirm: "acceptProfileMismatch" } });
    expect((await put({ acceptProfileMismatch: true })).status).toBe(200);

    const dup = await staff(`units/${unit.id}/duplicate-label`, { method: "POST", cookie: logisticsCookie, body: { opKey: op("dup"), note: "Vu sur deux boîtes" } });
    expect(dup.status).toBe(200);
    expect(dup.json.data.unit.saleState).toBe("BLOCKED");
    expect(dup.json.data.exceptionId).toBeTruthy();

    const overview = await staff(`overview?site=${world.site.id}`, { cookie: logisticsCookie });
    expect(overview.json.data.today).toMatchObject({ timezone: world.site.timezone, pairsEntered: 1, pairsShelved: 1 });
    expect(overview.json.data.health.databaseReadOnly).toBe(false);
  });

  it("serves the pair label as a one-page PDF and as SVG", async () => {
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const r = await receiveOne(w, batch.id, item.id);
    const pdf = await handleStaff(request(`/api/warehouse/units/${r.unit.id}/label`, { cookie: adminCookie }), ["units", r.unit.id, "label"]);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await pdf.arrayBuffer()).toString("latin1")).toContain("/Count 1");
    const svg = await handleStaff(request(`/api/warehouse/units/${r.unit.id}/label?format=svg`, { cookie: adminCookie }), ["units", r.unit.id, "label"]);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
  });
});

d("partner API — isolation through the HTTP surface", () => {
  it("needs a partner session; a staff cookie is not a partner; an inactive partner loses access", async () => {
    expect((await partner("summary")).status).toBe(401);
    expect((await partner("summary", { cookie: adminCookie })).status).toBe(401);
    const ghost = await sign({ partnerId: "00000000-0000-4000-8000-000000000000", partnerKey: "GHOST" });
    expect((await partner("summary", { cookie: `partner_auth=${ghost}` })).status).toBe(401);
    const inactive = await makePartner(w.db);
    await w.db.$executeRawUnsafe(`UPDATE "Partner" SET "active" = false WHERE "id" = $1`, inactive.id);
    expect((await partner("summary", { cookie: `partner_auth=${await sign({ partnerId: inactive.id, partnerKey: inactive.key })}` })).status).toBe(401);
  });

  it("the allow-list is fail-closed: empty = no partner, a listed key or * opens the stock view", async () => {
    const cookie = `partner_auth=${await sign({ partnerId: w.partner.id, partnerKey: w.partner.key })}`;
    const status = async (value: string | undefined) => {
      if (value === undefined) delete process.env.WAREHOUSE_PARTNER_ALLOWLIST;
      else process.env.WAREHOUSE_PARTNER_ALLOWLIST = value;
      const r = await partner("summary", { cookie });
      if (r.status !== 200) expect(r.json.error.code).toBe("MODULE_DISABLED");
      return r.status;
    };
    try {
      expect(await status(undefined)).toBe(404);
      expect(await status("")).toBe(404);
      expect(await status("SOMEONE_ELSE")).toBe(404);
      expect(await status(`someone_else, ${w.partner.key.toLowerCase()} `)).toBe(200);
      expect(await status("*")).toBe(200);
      // The export and a direct link follow the same switch.
      process.env.WAREHOUSE_PARTNER_ALLOWLIST = "SOMEONE_ELSE";
      expect((await partner("units/export", { cookie })).status).toBe(404);
      expect((await partner("units/00000000-0000-4000-8000-000000000000", { cookie })).status).toBe(404);
    } finally {
      process.env.WAREHOUSE_PARTNER_ALLOWLIST = "*";
    }
  });

  it("lists, detail, export and requests are scoped by the session — query parameters cannot widen the scope", async () => {
    const world = await makeWorld();
    const rival = await makePartner(world.db, "Rival");
    const item = await makeItem(world.db);
    const mine = await receiveOne(world, (await makeReceivingBatch(world)).id, item.id);
    const theirs = await receiveOne(world, (await makeReceivingBatch(world, { ownerPartnerId: rival.id })).id, item.id);
    const cookie = `partner_auth=${await sign({ partnerId: world.partner.id, partnerKey: world.partner.key })}`;

    const list = await partner(`units?partnerId=${rival.id}&ownerPartnerId=${rival.id}&ownerKind=OWN&siteId=${world.site.id}&includeOut=true`, { cookie });
    expect(list.status).toBe(200);
    expect(list.json.data.items.map((u: any) => u.id)).toEqual([mine.unit.id]);
    const grouped = await partner(`units?group=item&partnerId=${rival.id}`, { cookie });
    expect(grouped.json.data.items.reduce((s: number, g: any) => s + g.quantity, 0)).toBe(1);
    const summary = await partner(`summary?partnerId=${rival.id}`, { cookie });
    expect(summary.json.data.held).toBe(1);

    const foreign = await partner(`units/${theirs.unit.id}`, { cookie });
    const unknown = await partner("units/00000000-0000-4000-8000-000000000000", { cookie });
    expect(foreign.status).toBe(404);
    expect(foreign.json).toEqual(unknown.json);
    // The full label code is not an entry either.
    expect((await partner(`units/${encodeURIComponent(theirs.unit.labelCode)}`, { cookie })).status).toBe(404);

    const own = await partner(`units/${mine.unit.id}`, { cookie });
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.json)).not.toMatch(/CART|locationCode|operator|station|margin/);

    const csv = await partner("units/export", { cookie });
    expect(csv.res.headers.get("content-type")).toContain("text/csv");
    expect(csv.text).toContain(mine.unit.shortRef);
    expect(csv.text).not.toContain(theirs.unit.shortRef);

    const sneaky = await partner("requests", { method: "POST", cookie, body: { unitId: theirs.unit.id, partnerId: rival.id, type: "PRICE_CHANGE", message: "Baissez ce prix" } });
    expect(sneaky.status).toBe(404);
    const ok = await partner("requests", { method: "POST", cookie, body: { unitId: mine.unit.id, partnerId: rival.id, type: "PRICE_CHANGE", message: "Merci de revoir le prix", requestedPublicPrice: "150" } });
    expect(ok.status).toBe(200);
    const rivalCookie = `partner_auth=${await sign({ partnerId: rival.id, partnerKey: rival.key })}`;
    expect((await partner("requests", { cookie: rivalCookie })).json.data).toEqual([]);
    expect((await partner("requests", { cookie })).json.data.length).toBe(1);
    // The partner API has no write route on stock, prices or state.
    for (const path of [`units/${mine.unit.id}`, "prices/unit", `units/${mine.unit.id}/sale`]) {
      const res = await partner(path, { method: "POST", cookie, body: { publicPrice: "1", saleState: "SALE_AUTHORIZED" } });
      expect(res.status).toBe(404);
    }
    // Staff routes are unreachable with a partner cookie.
    expect((await staff(`units/${mine.unit.id}`, { cookie })).status).toBe(401);
    void admin;
  });
});
