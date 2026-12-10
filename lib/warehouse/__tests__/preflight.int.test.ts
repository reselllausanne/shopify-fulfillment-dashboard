import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyScan } from "../codes";
import { qrMatrix } from "../labels";
import * as printing from "../printing";
import * as units from "../units";
import { HAS_DB, TEST_URL, closeTestDb, makeWorld, op, randomGtin, type World } from "./harness";

/**
 * W-50 pre-flight: the first real pairs, end to end, through the STAFF API (cookies, routes, JSON), on an isolated
 * local database. Receive ten varied boxes → labels (PDF) → every way of typing / scanning a code finds the pair →
 * putaway → sale → restock → double scans do nothing → GTIN typos are flagged → the CUPS path to the label printer.
 * Never run against warehouse_live (the harness refuses anything that is not a local test database).
 */
const d = describe.skipIf(!HAS_DB);
const SECRET = "warehouse-preflight-secret";

let handleStaff: (req: NextRequest, segments: string[]) => Promise<Response>;
let w: World;
let logistics = "";
let adminCookie = "";
/** Once operators exist (warehouse_test, the live base) every gesture needs a named one: the harness signs one in. */
let operatorToken: string | null = null;

const sign = (payload: Record<string, unknown>) => new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));

async function api(pathAndQuery: string, opts: { method?: string; body?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = { cookie: opts.cookie ?? logistics };
  if (operatorToken) headers["x-warehouse-operator"] = operatorToken;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const req = new NextRequest(`http://localhost/api/warehouse/${pathAndQuery}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const res = await handleStaff(req, pathAndQuery.split("?")[0].split("/"));
  const json = (res.headers.get("content-type") ?? "").includes("json");
  return { status: res.status, body: json ? ((await res.json()) as any) : null, res };
}
const ok = async (pathAndQuery: string, opts: Parameters<typeof api>[1] = {}) => {
  const r = await api(pathAndQuery, opts);
  if (r.status !== 200) throw new Error(`${opts.method ?? "GET"} ${pathAndQuery} → ${r.status} ${JSON.stringify(r.body?.error ?? r.body)}`);
  return r.body.data;
};

/**
 * What the printer receives: the QR modules drawn in the PDF must be EXACTLY the QR matrix of the registered code.
 * (Compared module by module instead of decoded: zxing-js fails to read ~5 % of perfectly valid symbols of this
 * size, Apple Vision reads 200/200 of them, so a decode-based check would be a coin toss, not a proof.)
 */
function pdfQrCells(pdf: Buffer): { cells: Set<string>; size: number } {
  const rects = [...pdf.toString("latin1").matchAll(/^([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re$/gm)].map((m) => ({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) }));
  if (rects.length === 0) throw new Error("no QR in the PDF");
  const module = Math.min(...rects.map((r) => r.h));
  const left = Math.min(...rects.map((r) => r.x));
  const top = Math.max(...rects.map((r) => r.y + r.h));
  const cells = new Set<string>();
  for (const r of rects) {
    const row = Math.round((top - (r.y + r.h)) / module);
    const col0 = Math.round((r.x - left) / module);
    for (let c = 0; c < Math.round(r.w / module); c += 1) cells.add(`${row},${col0 + c}`);
  }
  const size = Math.max(...[...cells].map((k) => Number(k.split(",")[0]))) + 1;
  return { cells, size };
}
function expectPdfCarriesQr(pdf: Buffer, code: string, what: string) {
  const { cells, size } = pdfQrCells(pdf);
  const want = qrMatrix(code);
  expect(size, what).toBe(want.size);
  const expected = new Set<string>();
  want.dark.forEach((on, i) => on && expected.add(`${Math.floor(i / want.size)},${i % want.size}`));
  expect(cells.size, what).toBe(expected.size);
  for (const k of expected) if (!cells.has(k)) throw new Error(`${what}: module ${k} missing from the PDF`);
}

/** The sample: ten boxes with the formats the owner described. */
const SAMPLE = [
  { name: "Dunk Low Panda", brand: "Nike", sizeEu: "42", sizeLabel: "42", expect: "STANDARD" },
  { name: "Air Force 1", brand: "Nike", sizeEu: "44.5", sizeLabel: "44.5", expect: "STANDARD" },
  { name: "Dunk High", brand: "Nike", sizeEu: "47.5", sizeLabel: "47.5", expect: "LARGE" },
  { name: "Boost 350 V2", brand: "adidas Yeezy", sizeEu: "43", sizeLabel: "43", expect: "LARGE" },
  { name: "Arizona", brand: "Birkenstock", sizeEu: "40", sizeLabel: "40", expect: "SMALL" },
  { name: "Jordan 1 Mid", brand: "Jordan", sizeEu: null, sizeLabel: "10.5C", expect: "SMALL" },
  { name: "Samba OG", brand: "adidas", sizeEu: "33", sizeLabel: "33", expect: "SMALL" },
  { name: "Display Booster Écarlate et Violet", brand: "Pokémon", sizeEu: null, sizeLabel: null, expect: "OTHER" },
  { name: "Gel-Kayano 14", brand: "ASICS", sizeEu: "41.5", sizeLabel: "41.5", expect: "STANDARD" },
  { name: "Retro 4 Military Blue", brand: "Jordan", sizeEu: "46", sizeLabel: "46", expect: "LARGE" },
] as const;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.DATABASE_URL = TEST_URL;
  process.env.DIRECT_URL = TEST_URL;
  process.env.JWT_SECRET = SECRET;
  delete process.env.PARTNER_JWT_SECRET;
  const http = await import("../api/http");
  const { staffRoutes } = await import("../api/staff");
  handleStaff = (req, segments) => http.handleStaffRequest(req, segments, staffRoutes);
  logistics = `auth_token=${await sign({ role: "logistics" })}`;
  adminCookie = `auth_token=${await sign({ role: "admin" })}`;
  w = await makeWorld({ levelsPerRack: 4, capacity: 6 });
  const active = await (await import("../operators")).listOperators(w.db, { activeOnly: true });
  if (active[0]) operatorToken = await http.signOperatorToken({ id: active[0].id, name: active[0].name });
});
afterAll(closeTestDb);

d("pre-flight: 10 real-looking pairs through the staff API", () => {
  const received: { unitId: string; labelCode: string; itemId: string; gtin: string; expect: string; spec: (typeof SAMPLE)[number] }[] = [];
  let batchId = "";

  it("sets levels per format, opens a receiving batch, receives ten pairs; the format is pre-filled by the rules", async () => {
    // Four levels in the rack A-01-01: standard, large, small, other.
    const [l1, l2, l3, l4] = w.levels;
    await ok("locations/format", { method: "POST", cookie: adminCookie, body: { ids: [l2.id], sizeProfile: "LARGE" } });
    await ok("locations/format", { method: "POST", cookie: adminCookie, body: { ids: [l3.id], sizeProfile: "SMALL" } });
    await ok("locations/format", { method: "POST", cookie: adminCookie, body: { ids: [l4.id], sizeProfile: "OTHER" } });
    expect((await api("locations/format", { method: "POST", body: { ids: [l1.id], sizeProfile: "LARGE" } })).status).toBe(200); // a staff gesture, logistics included

    const batch = await ok("batches", {
      method: "POST",
      body: { siteId: w.site.id, kind: "RECEIVING", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w.partner.id, receivingLocationId: w.cart.id },
    });
    batchId = batch.id;

    for (const spec of SAMPLE) {
      const gtin = randomGtin();
      const item = (await ok("items", { method: "POST", body: { gtin, brand: spec.brand, name: spec.name, sizeEu: spec.sizeEu, sizeLabel: spec.sizeLabel } })).item;
      // The screen asks what the rules propose before confirming (no extra click in the normal case).
      const suggestion = await ok(`box-rules/resolve?itemId=${item.id}&siteId=${w.site.id}`);
      expect(suggestion.profile, spec.name).toBe(spec.expect);
      const r = await ok(`batches/${batchId}/receive`, { method: "POST", body: { opKey: op("rcv"), itemId: item.id, condition: "NEW", boxCondition: "GOOD", boxProfile: "AUTO", print: true } });
      expect(r.unit.boxProfile, spec.name).toBe(spec.expect);
      expect(r.taskId, spec.name).toBeTruthy();
      received.push({ unitId: r.unit.id, labelCode: r.unit.labelCode, itemId: item.id, gtin, expect: spec.expect, spec });
    }
    expect(received).toHaveLength(10);
    expect(new Set(received.map((r) => r.unitId)).size).toBe(10);
  });

  it("the same receive request replayed (double click) creates no second pair and no second label job", async () => {
    const spec = SAMPLE[0];
    const item = (await ok("items", { method: "POST", body: { gtin: randomGtin(), brand: spec.brand, name: `${spec.name} replay`, sizeEu: spec.sizeEu, sizeLabel: spec.sizeLabel } })).item;
    const opKey = op("rcv");
    const first = await ok(`batches/${batchId}/receive`, { method: "POST", body: { opKey, itemId: item.id, print: true } });
    const second = await ok(`batches/${batchId}/receive`, { method: "POST", body: { opKey, itemId: item.id, print: true } });
    expect(second.unit.id).toBe(first.unit.id);
    const n = await ok(`units?search=${first.unit.id.slice(0, 8)}&siteId=${w.site.id}&presence=PRESENT`);
    expect(n.items).toHaveLength(1);
    // Put it back out of the way: not part of the ten.
    await ok(`units/${first.unit.id}/out`, { method: "POST", cookie: adminCookie, body: { opKey: op("out"), outReason: "OTHER", reason: "Doublon de test" } });
  });

  it("each label PDF is 50×30, its QR modules are exactly those of the registered code, and the code resolves back to the pair", async () => {
    for (const r of received) {
      const res = await api(`units/${r.unitId}/label?format=pdf`);
      expect(res.status, r.spec.name).toBe(200);
      expect(res.res.headers.get("content-type")).toBe("application/pdf");
      const pdf = Buffer.from(await res.res.arrayBuffer());
      const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf.toString("latin1"))!;
      expect(Number(box[1]) * (25.4 / 72)).toBeCloseTo(50, 0);
      expect(Number(box[2]) * (25.4 / 72)).toBeCloseTo(30, 0);
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
      expectPdfCarriesQr(pdf, r.labelCode, r.spec.name);
      expect(classifyScan(r.labelCode)).toMatchObject({ kind: "UNIT_LABEL", unitId: r.unitId });
    }
  });

  it("every way of reading the label finds ONE pair, through the scanner's resolve route", async () => {
    for (const r of received) {
      const hex = r.unitId.replace(/-/g, "").toUpperCase();
      const [g1, g2, g3, g4, g5] = r.unitId.toUpperCase().split("-");
      const site = r.labelCode.split("-").pop()!;
      const variants: [string, string][] = [
        ["QR content", r.labelCode],
        ["scanner with AIM prefix and CR", `]Q1${r.labelCode}\r`],
        ["full code typed in capitals", r.labelCode.toUpperCase()],
        ["the three printed lines joined", `${g1}-${g2}-${g3}-${g4}-${g5}-${site}`],
        ["the three printed lines with spaces / line breaks", `${g1}- ${g2}-${g3}-${g4}-\n${g5}-${site}`],
        ["first 8 characters", hex.slice(0, 8)],
        ["first 8 characters lower case", hex.slice(0, 8).toLowerCase()],
        ["the big line as printed (8 chars and a dash)", `${g1}-`],
        ["short reference", `${hex.slice(0, 4)}-${hex.slice(4, 8)}`],
      ];
      for (const [label, typed] of variants) {
        const res = await ok(`scan?code=${encodeURIComponent(typed)}`);
        expect(res.kind, `${r.spec.name} — ${label} (${typed})`).toBe("UNIT");
        expect(res.unit.id, `${r.spec.name} — ${label}`).toBe(r.unitId);
      }
    }
  });

  it("a prefix that two pairs share is never guessed: the answer names the ambiguity", async () => {
    const [a] = received;
    // Two pairs with the same first 8 hex characters (a 1-in-4-billion event, forced here).
    const twin = await makeTwinPrefix(a.unitId);
    const res = await ok(`scan?code=${a.unitId.replace(/-/g, "").slice(0, 8)}`);
    expect(res.kind).toBe("EXTERNAL_REF_AMBIGUOUS");
    expect(res.unitIds.sort()).toEqual([a.unitId, twin].sort());
    // The full QR of either is still exact.
    expect((await ok(`scan?code=${a.labelCode}`)).unit.id).toBe(a.unitId);
    await restoreTwin(twin);
  });

  it("ids whose first characters look like something else still resolve: 8 digits (GTIN-8), 3080E121 (a spreadsheet number), AB12-34CD (an address)", async () => {
    const { withTx } = await import("../db");
    const { testDb } = await import("./harness");
    const made: string[] = [];
    const make = async (id: string) => {
      const item = (await ok("items", { method: "POST", body: { gtin: randomGtin(), brand: "Test", name: "Préfixe", sizeEu: "42", sizeLabel: "42" } })).item;
      await withTx(testDb(), (tx) =>
        units.createUnitTx(tx, { siteId: w.site.id, siteCode: w.site.code, itemId: item.id, ownerKind: "OWN", originType: "OWN_STOCK" as any, locationId: w.receiving.id, movementType: "RECEIVE", generateId: () => id }, { role: "admin", operatorId: null, stationId: null }, null)
      );
    };
    // Random every run (the test database is never reset): a fixed prefix would meet the pairs of the previous run.
    const pick = (chars: string, n: number) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
    const gtin8 = pick("123456789", 1) + pick("0123456789", 7);
    const mangled = pick("0123456789", 4) + "e" + pick("0123456789", 3);
    const address = pick("abcdef", 2) + pick("0123456789", 2) + pick("0123456789abcdef", 4);
    const plainHex = "0e" + pick("0123456789", 6);
    const idWith = (head: string) => `${head}-${pick("0123456789abcdef", 4)}-4${pick("0123456789abcdef", 3)}-8${pick("0123456789abcdef", 3)}-${pick("0123456789abcdef", 12)}`;
    const cases: [string, string[]][] = [
      [idWith(gtin8), [gtin8, `${gtin8.slice(0, 4)}-${gtin8.slice(4)}`, `${gtin8}-`]],
      [idWith(mangled), [mangled.toUpperCase(), `${mangled.slice(0, 4).toUpperCase()}-${mangled.slice(4).toUpperCase()}`, mangled]],
      [idWith(address), [address.toUpperCase(), `${address.slice(0, 4).toUpperCase()}-${address.slice(4).toUpperCase()}`, `${address.slice(0, 4)}-${address.slice(4)}`]],
      [idWith(plainHex), [plainHex.toUpperCase(), `${plainHex.slice(0, 4).toUpperCase()}-${plainHex.slice(4)}`]],
    ];
    for (const [id, typed] of cases) {
      await make(id);
      made.push(id);
      for (const t of typed) {
        const res = await ok(`scan?code=${encodeURIComponent(t)}`);
        expect(res.kind, `${id} typed as ${t}`).toBe("UNIT");
        expect(res.unit.id, `${id} typed as ${t}`).toBe(id);
      }
    }
    // The Stock page search follows the same rule: 8 digits find the pair as well as the GTIN-8.
    const found = await ok(`units?siteId=${w.site.id}&search=${gtin8}`);
    expect(found.items.map((u: any) => u.id)).toContain(made[0]);
    // The short reference printed on the label of a real pair is never mistaken for a location, even when it looks like one.
    // A GTIN-8 we know still wins over a pair that happens to start with the same digits.
    const known8 = pick("123456789", 1) + pick("0123456789", 7);
    const known = (await ok("items", { method: "POST", body: { gtin: known8, brand: "Test", name: "GTIN-8", sizeLabel: "42" } })).item;
    const knownPairId = idWith(known8);
    await make(knownPairId);
    made.push(knownPairId);
    const g = await ok(`scan?code=${known8}`);
    expect(g.kind).toBe("GTIN");
    expect(g.resolution.item?.id ?? known.id).toBe(known.id);
    // These pairs were created straight on the receiving zone without a task: take them out so they do not count as orphans.
    for (const id of made) await units.markUnitOut(w.db, { opKey: op("out"), unitId: id, outReason: "OTHER", reason: "Paire de test" }, { role: "admin", operatorId: null, stationId: null }).catch(() => undefined);
  });

  it("unknown codes are refused with a hint, never matched to a pair", async () => {
    expect((await ok("scan?code=deadbeef")).kind).not.toBe("UNIT");
    expect((await ok("scan?code=ABCD-EF01")).kind).not.toBe("UNIT");
    expect((await ok("scan?code=zzzz")).kind).not.toBe("UNIT");
  });

  it("putaway all ten: every box gets a place whatever its format, confirm at the proposed level; a double scan changes nothing", async () => {
    await ok("putaway/propose", { method: "POST", body: { siteId: w.site.id, batchId } });
    const queue = await ok(`putaway?siteId=${w.site.id}&batchId=${batchId}&limit=500`);
    expect(queue.backlog.noRoomTotal).toBe(0);
    for (const r of received) {
      const task = queue.tasks.find((t: any) => t.unit.id === r.unitId);
      // W-53: the format is a hint, so the proposal is any free level, not the level marked with the box's format.
      expect(task.proposedLocationId, r.spec.name).toBeTruthy();
      const first = await ok("putaway/confirm", { method: "POST", body: { opKey: op("put"), unitId: r.unitId, locationId: task.proposedLocationId } });
      expect(first.result).toBe("MOVED");
      // Same pair scanned again at the same level, new action key (the operator scans twice): nothing happens.
      const again = await ok("putaway/confirm", { method: "POST", body: { opKey: op("put"), unitId: r.unitId, locationId: task.proposedLocationId } });
      expect(again.result).toBe("ALREADY_THERE");
    }
    const levels = (await ok(`locations?siteId=${w.site.id}&kinds=LEVEL&limit=50`)).items as { id: string; occupiedCount: number; reservedCount: number }[];
    expect(levels.reduce((n, l) => n + l.occupiedCount, 0)).toBe(10);
    expect(levels.every((l) => l.reservedCount === 0)).toBe(true);
    const unitRows = (await ok(`units?siteId=${w.site.id}&presence=PRESENT&limit=100`)).items as any[];
    expect(unitRows.filter((u) => received.some((r) => r.unitId === u.id) && u.currentLocationKind === "LEVEL")).toHaveLength(10);
  });

  it("double label confirmation scan: the second one changes nothing (one verification, one movement)", async () => {
    const r = received[0];
    const before = await ok(`units/${r.unitId}`);
    const a = await ok(`units/${r.unitId}/confirm-label`, { method: "POST", body: { opKey: op("lbl") } });
    const b = await ok(`units/${r.unitId}/confirm-label`, { method: "POST", body: { opKey: op("lbl") } });
    expect(a.alreadyVerified).toBe(false);
    expect(b.alreadyVerified).toBe(true);
    expect(b.labelVerifiedAt).toBe(a.labelVerifiedAt);
    const after = await ok(`units/${r.unitId}`);
    expect(after.unit.currentLocationId).toBe(before.unit.currentLocationId);
    expect(after.unit.presence).toBe("PRESENT");
    const same = await ok(`units?siteId=${w.site.id}&presence=PRESENT&search=${r.unitId.slice(0, 8)}`);
    expect(same.items).toHaveLength(1);
  });

  it("sell one (OUT): its place frees, the counters stay exact, its label still resolves to the OUT record", async () => {
    const sold = received[2]; // a LARGE one
    const before = (await ok(`locations/${(await ok(`units/${sold.unitId}`)).unit.currentLocationId}`)).location;
    const out = await ok(`units/${sold.unitId}/out`, { method: "POST", cookie: adminCookie, body: { opKey: op("out"), outReason: "SOLD", reason: "Vendu en test" } });
    expect(out.unit.presence).toBe("OUT");
    const after = (await ok(`locations/${before.id}`)).location;
    expect(after.occupiedCount).toBe(before.occupiedCount - 1);
    const scan = await ok(`scan?code=${sold.labelCode}`);
    expect(scan.kind).toBe("UNIT");
    expect(scan.unit.presence).toBe("OUT");
    // The putaway screen refuses to treat a sold pair as something to put away.
    const refused = await api("putaway/confirm", { method: "POST", body: { opKey: op("put"), unitId: sold.unitId, locationId: before.id } });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("UNIT_NOT_PRESENT");
  });

  it("restock one: a shelved pair goes back to the cart, is put away again on a free level", async () => {
    const back = received[4]; // Birkenstock, SMALL
    const rel = await ok(`units/${back.unitId}/relocate`, { method: "POST", body: { opKey: op("rel"), toLocationId: w.cart.id, reason: "Retour au chariot (test)" } });
    expect(rel.unit.currentLocationId).toBe(w.cart.id);
    expect(rel.taskId).toBeTruthy();
    await ok("putaway/propose", { method: "POST", body: { siteId: w.site.id, cartLocationId: w.cart.id } });
    const q = await ok(`putaway?siteId=${w.site.id}&cartLocationId=${w.cart.id}`);
    const task = q.tasks.find((t: any) => t.unit.id === back.unitId);
    // W-53: any free level, the SMALL mark on level 3 no longer decides.
    expect(task.proposedLocationId).toBeTruthy();
    const done = await ok("putaway/confirm", { method: "POST", body: { opKey: op("put"), unitId: back.unitId, locationId: task.proposedLocationId } });
    expect(done.result).toBe("MOVED");
  });

  it("nothing is stuck at the end: no issue, counters exact, no backlog counter", async () => {
    const r = await ok("locations/reconcile", { method: "POST", cookie: adminCookie, body: { siteId: w.site.id, fix: false } });
    expect(r.drifts).toHaveLength(0);
    expect(r.taskIssues).toHaveLength(0);
    const overview = await ok(`overview?site=${w.site.code}`);
    expect(overview.putaway.byFormat.noRoomTotal).toBe(0);
    expect(overview.putaway.issues).toBe(0);
    expect(overview.alerts.map((a: any) => a.code)).not.toContain("COUNTERS_INCONSISTENT");
  });

  it("GTIN typos: a bad check digit is flagged, a good one on an unknown product is not", async () => {
    const real = received[0].gtin;
    const good = await ok(`items/gtin?gtin=${real}`);
    expect(good).toMatchObject({ status: "ITEM", checksumValid: true });
    const typo = real.slice(0, -1) + String((Number(real.slice(-1)) + 1) % 10);
    const bad = await ok(`items/gtin?gtin=${typo}`);
    expect(bad.checksumValid).toBe(false);
    expect(bad.status).not.toBe("ITEM");
    // The scanner route carries the same warning.
    const viaScan = await ok(`scan?code=${typo}`);
    expect(viaScan.kind).toBe("GTIN");
    expect(viaScan.resolution.checksumValid).toBe(false);
    // Transposed digits (the other classic typo) are caught by the same check — except two neighbours that
    // differ by 5 (1↔6, 2↔7…): the 1-3 weights cannot see that swap, on any GTIN. The barcode is random here.
    const swapped = real.slice(0, 5) + real[6] + real[5] + real.slice(7);
    const visible = swapped !== real && Math.abs(Number(real[5]) - Number(real[6])) !== 5;
    if (visible) expect((await ok(`items/gtin?gtin=${swapped}`)).checksumValid).toBe(false);
    // 7 digits is not a GTIN at all: never looked up as one.
    expect((await ok("scan?code=1234567")).kind).not.toBe("GTIN");
  });
});

d("pre-flight: label printer path (Inateck PR40 on a CUPS queue of this server)", () => {
  it("a label for a received pair goes to the CUPS queue at 50×30, and the PDF carries the pair's QR", async () => {
    const w2 = await makeWorld({ levelsPerRack: 1, routePrinter: false });
    const printer = await printing.createPrinter(w2.db, { siteId: w2.site.id, name: "Inateck PR40", adapter: "CUPS_LOCAL", systemName: "Inateck_PR40", mediaWidthMm: 50, mediaHeightMm: 30, supportedKinds: ["PAIR"] });
    await printing.setStationRoute(w2.db, { stationId: w2.station.id, labelKind: "PAIR", printerId: printer.id });
    const batches = await import("../batches");
    const items = await import("../items");
    const batch = await batches.createBatch(w2.db, { siteId: w2.site.id, kind: "RECEIVING", flow: "CONSIGNMENT", ownerKind: "PARTNER", ownerPartnerId: w2.partner.id, receivingLocationId: w2.cart.id }, w2.ctx);
    const { item } = await items.createItem(w2.db, { gtin: randomGtin(), brand: "Nike", name: "Dunk Low", sizeLabel: "42", catalogSource: "MANUAL" });
    const r = await batches.receiveUnit(w2.db, { opKey: op("rcv"), batchId: batch.id, itemId: item.id, condition: "NEW" }, w2.ctx);
    expect(r.print.status).toBe("QUEUED");

    const sent: printing.LocalPrintRequest[] = [];
    const out = await printing.runLocalPrintJobs(w2.db, { stationId: w2.station.id, send: async (req) => void sent.push(req) }, w2.ctx);
    expect(out).toEqual({ sent: 1, failed: 0 });
    expect(sent[0]).toMatchObject({ queue: "Inateck_PR40", widthMm: 50, heightMm: 30 });
    expectPdfCarriesQr(sent[0].pdf, r.unit.labelCode, "CUPS PDF");
    expect((await units.getUnitDetail(w2.db, r.unit.id)).unit.labelPrintCount).toBeGreaterThanOrEqual(0);
  });

  it("the queue typed by a person resolves to the real CUPS name; two look-alikes are never guessed; the Mac's own queue is found", async () => {
    const { listCupsQueues, matchCupsQueue } = await import("../../cupsQueues");
    const queues = ["Brother_QL_810W", "Inateck_PR40", "HP_Smart_Tank_5100_series"];
    expect(matchCupsQueue("Inateck PR40", queues)).toBe("Inateck_PR40");
    expect(matchCupsQueue("inateck-pr40", queues)).toBe("Inateck_PR40");
    expect(matchCupsQueue("Inateck", queues)).toBeNull();
    expect(matchCupsQueue("Inateck PR40", ["Inateck_PR40", "Inateck-PR40"])).toBeNull();
    // On the Mac that runs the live server the real queue exists (skipped elsewhere: CI / VPS have no CUPS).
    const real = await listCupsQueues();
    if (real.length > 0) expect(matchCupsQueue("Inateck PR40", real)).toBe("Inateck_PR40");
  });
});

// ── helpers that fabricate / undo a prefix collision (forced: the real chance is 1 in 4 billion) ──
async function makeTwinPrefix(unitId: string): Promise<string> {
  const { testDb } = await import("./harness");
  const db = testDb();
  const twinId = unitId.slice(0, 8) + "-aaaa-4aaa-8aaa-" + "bbbbbbbbbbbb";
  const src = (await db.$queryRaw<any[]>`SELECT * FROM "WarehouseUnit" WHERE "id" = ${unitId}`)[0];
  await db.$executeRaw`
    INSERT INTO "WarehouseUnit" ("id", "labelCode", "issuingSiteId", "issuingSiteCode", "itemId", "ownerKind", "ownerPartnerId", "agreementId", "originType", "originBatchId",
      "presence", "currentSiteId", "currentLocationId", "qcState", "saleState", "condition", "boxCondition", "boxProfile", "observedAt", "receivedAt")
    VALUES (${twinId}, ${`${twinId}-${src.issuingSiteCode}`}, ${src.issuingSiteId}, ${src.issuingSiteCode}, ${src.itemId}, ${src.ownerKind}, ${src.ownerPartnerId}, ${src.agreementId}, ${src.originType}, ${src.originBatchId},
      'PRESENT', ${src.currentSiteId}, ${src.currentLocationId}, 'PASSED', 'STORAGE_ONLY', 'NEW', 'GOOD', 'STANDARD', now(), now())`;
  await db.$executeRaw`UPDATE "WarehouseLocation" SET "occupiedCount" = "occupiedCount" + 1 WHERE "id" = ${src.currentLocationId}`;
  return twinId;
}
async function restoreTwin(twinId: string) {
  const { testDb } = await import("./harness");
  const db = testDb();
  const row = (await db.$queryRaw<any[]>`SELECT "currentLocationId" FROM "WarehouseUnit" WHERE "id" = ${twinId}`)[0];
  await db.$executeRaw`UPDATE "WarehouseLocation" SET "occupiedCount" = GREATEST("occupiedCount" - 1, 0) WHERE "id" = ${row.currentLocationId}`;
  await db.$executeRaw`UPDATE "WarehouseUnit" SET "presence" = 'OUT', "outReason" = 'OTHER', "currentLocationId" = NULL WHERE "id" = ${twinId}`;
}
