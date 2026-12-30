import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShippingRow } from "@/lib/warehouse/shipping";

vi.mock("@/app/lib/labelPresent", () => ({
  openLabelPrintDialog: vi.fn(() => true),
  toBlobFromBase64: vi.fn(() => new Blob([])),
  blobToBase64: vi.fn(async (b: Blob) => Buffer.from(await b.arrayBuffer()).toString("base64")),
}));
// No QZ Tray in tests: the label printer is not ready, the print window is the fallback.
vi.mock("@/app/lib/printStationClient", () => ({
  tryStationAutoPrint: vi.fn(async () => ({ ok: false, skipped: true, reason: "qz_not_connected" })),
  qzPrintPdfOnPrinter: vi.fn(async () => ({ ok: false, error: "qz_not_connected" })),
  listQzPrinters: vi.fn(async () => []),
  findA4Printer: vi.fn(async () => null),
  loadPrintStationConfig: vi.fn(() => ({ printerName: "", autoPrintEnabled: false, autoPrintOnCertainMatch: false, silentPrintValidated: false })),
}));

const queued: { kind: string; title: string; objectId: string }[] = [];
vi.mock("../_lib/api", async (orig) => ({
  ...(await orig<typeof import("../_lib/api")>()),
  whPost: vi.fn(async (_path: string, body: { kind: string; title: string; objectId: string }) => {
    queued.push({ kind: body.kind, title: body.title, objectId: body.objectId });
    return { status: "QUEUED" };
  }),
}));

import { markInit, ORIGIN_HEADER, WAREHOUSE_ORIGIN } from "./origin";
import { setAutoPrintKinds } from "../_lib/autoPrint";
import { openLabelPrintDialog } from "@/app/lib/labelPresent";
import { addToBox, closeBox, decathlonReprint, decathlonShip, fulfillShopify, galaxusDirectLabel, returnToHome, shipParcel, shopifyAnchor, warehouseShipmentLabel } from "./ship";

const row = (line: string, extra: Partial<ShippingRow> = {}): ShippingRow => ({
  channel: "SHOPIFY",
  channelLabel: "Shopify",
  orderRef: "#1001",
  orderKey: "gid://shopify/Order/1001",
  lineRef: `gid://shopify/LineItem/${line}`,
  productName: "Modèle",
  sizeLabel: "EU 42",
  gtin: "0195866123458",
  sku: null,
  imageUrl: null,
  customerName: null,
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  key: `SHOPIFY:gid://shopify/LineItem/${line}:0`,
  unitNo: 1,
  unitCount: 1,
  step: "ARRIVED",
  pair: null,
  tracking: null,
  supplierRef: null,
  eta: null,
  late: false,
  ageDays: 1,
  purchasedAt: null,
  bookState: null,
  blocked: null,
  note: null,
  ...extra,
});

type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let answer: (url: string) => { status?: number; body: unknown; blob?: boolean; raw?: boolean } = () => ({ body: { ok: true } });

beforeEach(() => {
  calls = [];
  answer = () => ({ body: { ok: true } });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const a = answer(url);
    if (a.raw) return new Response(String(a.body), { status: a.status ?? 200, headers: { "content-type": "application/pdf" } });
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("window", { open: vi.fn(() => null) });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
});
afterEach(() => {
  setAutoPrintKinds([]);
  queued.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const marked = (c: Call) => {
  const headers = new Headers(c.init.headers);
  expect(headers.get(ORIGIN_HEADER), `${c.url} header`).toBe(WAREHOUSE_ORIGIN);
  const method = String(c.init.method ?? "GET").toUpperCase();
  if (method !== "GET") expect(JSON.parse(String(c.init.body)).origin, `${c.url} body`).toBe(WAREHOUSE_ORIGIN);
};

describe("the warehouse marker", () => {
  it("is added to header and JSON body, and makes a body for a bodiless POST", () => {
    const a = markInit({ method: "POST", body: JSON.stringify({ x: 1 }) });
    expect(JSON.parse(String(a.body))).toEqual({ x: 1, origin: "warehouse" });
    expect(new Headers(a.headers).get("x-resell-origin")).toBe("warehouse");
    expect(JSON.parse(String(markInit({ method: "POST" }).body))).toEqual({ origin: "warehouse" });
    expect(markInit({}).body).toBeUndefined();
  });

  it("goes with every call the desk makes to a channel route", async () => {
    answer = (url) => (url.includes("packing-session/finalize") ? { body: { ok: true, results: [{ ok: true, ssccUrl: "/s", packingSlipUrl: "/p", labelUrl: "/l" }] } } : url.includes("packing-session") ? { body: { ok: false, rejected: { reason: "x" } } } : { body: { ok: true, labelData: { base64: "QUJD" } } });
    await fulfillShopify({ awb: "1Z1", orderId: "1", lineItemId: "2", selectedUnits: [], unitSelectionConfirmed: true, gtinFulfill: false, idempotencyKey: "k" });
    await galaxusDirectLabel({ orderDbId: "g", selection: [{ lineId: "L", quantity: 1 }] });
    await decathlonShip({ orderRef: "D1", items: [{ lineId: "l", quantity: 1 }] });
    await decathlonReprint("D1", null);
    await returnToHome("1Z1");
    await warehouseShipmentLabel("s1");
    await addToBox("4006381333931", []);
    await addToBox("4006381333931", [], "unit-1", { lineRef: "line-reserved", unitNo: 2 });
    expect(JSON.parse(String(calls.at(-1)?.init.body))).toMatchObject({
      galaxusOrderLineId: "line-reserved",
      galaxusUnitIndex: 1,
    });
    await closeBox([{ orderDbId: "g", orderId: "G", lineId: "L", unitIndex: 0, supplierPid: "P", gtin: null, deliveryNote: false, scanCode: "c" }]);
    const urls = new Set(calls.map((c) => c.url.replace(/\?.*$/, "")));
    for (const u of ["/api/fulfill-from-awb", "/api/scan-galaxus-direct-label", "/api/decathlon/orders/D1/ship", "/api/decathlon/orders/D1/documents/label", "/api/scan-return-to-home", "/api/galaxus/warehouse-shipments/s1/label", "/api/scan-awb/packing-session", "/api/scan-awb/packing-session/finalize"]) {
      expect(urls.has(u), u).toBe(true);
    }
    for (const c of calls) marked(c);
  });
});

describe("shadow answers: nothing left", () => {
  it("every route's shadow answer is a shadow result, never a shipment", async () => {
    answer = () => ({ body: { ok: true, shadow: true } });
    for (const r of [
      await fulfillShopify({ awb: "1Z1", orderId: "1", lineItemId: "2", selectedUnits: [], unitSelectionConfirmed: true, gtinFulfill: false, idempotencyKey: "k" }),
      await galaxusDirectLabel({ orderDbId: "g", selection: [{ lineId: "L", quantity: 1 }] }),
      await decathlonShip({ orderRef: "D1", items: [] }),
      await returnToHome("1Z1"),
    ]) {
      expect(r).toMatchObject({ ok: true, shadow: true, tracking: null, alreadyDone: false });
      expect(r.message).toContain("À blanc — rien n'est parti");
    }
    const box = await closeBox([]);
    expect(box).toMatchObject({ shadow: true, shipments: [] });
  });
});

describe("Shopify parcel: AWB and line from the same pair", () => {
  it("a mixed parcel names the line of the pair whose AWB is sent (was 409)", () => {
    const a = row("1");
    const b = row("2", { tracking: "1ZBBB222222222", key: "SHOPIFY:gid://shopify/LineItem/2:0" });
    // The book's purchase tracking names the line but is never stored as the StockX AWB.
    expect(shopifyAnchor([a, b])).toEqual({ awb: "1ZBBB222222222", lineRef: b.lineRef, gtinFulfill: false, persistAwb: false });
    expect(shopifyAnchor([a, b], [{ key: a.key, lineRef: a.lineRef, code: "1ZAAA111111111", via: "AWB" }])).toEqual({ awb: "1ZAAA111111111", lineRef: a.lineRef, gtinFulfill: false, persistAwb: true });
    expect(shopifyAnchor([a], [{ key: a.key, lineRef: a.lineRef, code: "0195866123458", via: "GTIN" }])).toEqual({ awb: "0195866123458", lineRef: a.lineRef, gtinFulfill: true, persistAwb: false });
  });

  it("an article with no parcel number and no barcode is still packed: the order line names the parcel", async () => {
    const bare = row("7", { gtin: null, tracking: null, key: "SHOPIFY:gid://shopify/LineItem/7:0" });
    expect(shopifyAnchor([bare])).toEqual({ awb: "LIGNE7", lineRef: bare.lineRef, gtinFulfill: true, persistAwb: false });
    // A barcode anywhere in the parcel still comes first.
    const b = row("2", { key: "SHOPIFY:gid://shopify/LineItem/2:0" });
    expect(shopifyAnchor([bare, b])).toMatchObject({ awb: b.gtin, lineRef: b.lineRef, gtinFulfill: true });
    expect(shopifyAnchor([])).toBeNull();
  });

  it("sends the parcel's units as the selection, confirmed, and NEEDS_UNIT_SELECTION is reported", async () => {
    const a = row("1");
    const b = row("2", { tracking: "1ZBBB222222222", key: "SHOPIFY:gid://shopify/LineItem/2:0" });
    await shipParcel([a, b]);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ awb: "1ZBBB222222222", shopifyOrderId: "1001", shopifyLineItemId: "2", unitSelectionConfirmed: true, gtinFulfill: false, persistAwb: false, notifyCustomer: true, origin: "warehouse" });
    expect(body.selectedUnits).toEqual([
      { lineItemId: "1", quantity: 1 },
      { lineItemId: "2", quantity: 1 },
    ]);
    answer = () => ({ status: 409, body: { ok: false, status: "NEEDS_UNIT_SELECTION", error: "choose" } });
    expect(await shipParcel([a])).toMatchObject({ ok: false, needsUnitSelection: true });
  });

  it("« Express A-Post » ticked: the route is asked for A-Post; not ticked, nothing is forced", async () => {
    await shipParcel([row("1")], [], { express: true });
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ forceExpress: true });
    await shipParcel([row("1")]);
    expect(JSON.parse(String(calls[1].init.body)).forceExpress).toBeUndefined();
  });

  it("Galaxus direct parcel: partial selection of the lines in the parcel", async () => {
    const g = (line: string) => row(line, { channel: "GALAXUS_DIRECT", orderKey: "gdb", lineRef: line, key: `GALAXUS_DIRECT:${line}:0` });
    await shipParcel([g("L1")]);
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ orderDbId: "gdb", selection: [{ lineId: "L1", quantity: 1 }], allowReprint: false });
  });
});

describe("who carries the marker", () => {
  it("/scan never sends it; the packing desk sends every channel call through the marked fetch", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const scan = readFileSync(join(process.cwd(), "app", "scan", "page.tsx"), "utf8");
    expect(scan).not.toMatch(/x-resell-origin|origin: "warehouse"|emballage\/origin|whFetch/);
    const desk = readFileSync(join(process.cwd(), "app", "warehouse", "emballage", "page.tsx"), "utf8");
    const ship = readFileSync(join(process.cwd(), "app", "warehouse", "emballage", "ship.ts"), "utf8");
    // The only unmarked fetch of the desk is the /scan search (a read).
    expect(desk.match(/(?<![A-Za-z])fetch\(/g)?.length ?? 0).toBe(1);
    expect(desk).toContain("fetch(`/api/scan-awb/suggest");
    expect(desk).toContain('whFetch("/api/scan-awb"');
    expect(ship).not.toMatch(/(?<![A-Za-z])fetch\(/);
  });
});

describe("station prints by itself (routes for shipping labels and A4)", () => {
  it("a closed carton sends SSCC + Swiss Post label to the label printer and the delivery note to A4, no tab", async () => {
    vi.useRealTimers();
    setAutoPrintKinds(["SHIPPING", "DOCUMENT"]);
    answer = (url) =>
      url.includes("packing-session/finalize")
        ? { body: { ok: true, results: [{ ok: true, sourceOrderDbIds: ["g"], ssccUrl: "/s", packingSlipUrl: "/p", labelUrl: "/l" }] } }
        : { body: "%PDF-1.4 x", raw: true };
    const box = await closeBox([{ orderDbId: "g", orderId: "G", lineId: "L", unitIndex: 0, supplierPid: "P", gtin: null, deliveryNote: true, scanCode: "c" }]);
    expect(box.ok).toBe(true);
    expect(queued.map((q) => q.kind)).toEqual(["SHIPPING", "DOCUMENT", "SHIPPING"]);
    expect(window.open).not.toHaveBeenCalled();
    expect(box.printed).toBe("SSCC : imprimé. Bon de livraison : imprimé. Étiquette Poste : imprimé.");
  });

  it("a Shopify parcel label goes to the queue instead of the browser dialog", async () => {
    vi.useRealTimers();
    setAutoPrintKinds(["SHIPPING"]);
    vi.mocked(openLabelPrintDialog).mockClear();
    answer = () => ({ body: { ok: true, labelData: { base64: "JVBERi0xLjQ=", mimeType: "application/pdf" } } });
    const r = await fulfillShopify({ awb: "1Z1", orderId: "1", lineItemId: "2", selectedUnits: [], unitSelectionConfirmed: true, gtinFulfill: false, idempotencyKey: "k" });
    expect(r.printed).toBe("Étiquette : imprimé.");
    expect(openLabelPrintDialog).not.toHaveBeenCalled();
    expect(queued).toEqual([{ kind: "SHIPPING", title: "Étiquette", objectId: "shopify:1" }]);
  });

  it("without routes nothing is queued: the old way stays", async () => {
    vi.useRealTimers();
    // The PDF label (already at the roll's size) opens as is in a print window.
    vi.mocked(window.open).mockReturnValueOnce({} as Window);
    answer = () => ({ body: { ok: true, labelData: { base64: "JVBERi0xLjQ=", mimeType: "application/pdf" } } });
    const r = await fulfillShopify({ awb: "1Z1", orderId: "1", lineItemId: "2", selectedUnits: [], unitSelectionConfirmed: true, gtinFulfill: false, idempotencyKey: "k" });
    expect(r.printed).toMatch(/fenêtre d'impression ouverte.*QZ Tray n'est pas ouvert/);
    expect(queued).toEqual([]);
  });
});
