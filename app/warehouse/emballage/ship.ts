"use client";

import { blobToBase64, presentLabel, type LabelResponse, type PresentOutcome } from "@/app/lib/labelPresent";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import { selectionOf, sessionPayload, type BoxUnit, type ScanSessionEntry } from "./pack";

/**
 * "This parcel is closed": the label and the channel's shipping record, through the same routes as the scan
 * screen. Each channel keeps its own route and rules; this file only chooses the route, sends what it needs
 * and shows the label. Nothing here builds a label or touches the stock.
 *
 *   Shopify          /api/fulfill-from-awb
 *   Galaxus direct   /api/scan-galaxus-direct-label
 *   Decathlon        /api/decathlon/orders/{id}/ship (+ its documents)
 *   Galaxus entrepôt /api/scan-awb/packing-session (a pair enters a carton), …/finalize (the carton is closed)
 *
 * Every call carries the warehouse marker (header x-resell-origin + body origin). While WAREHOUSE_SHIP_LIVE is off the
 * routes answer « à blanc » (shadow: true) without any external write: nothing ships, the parcel stays simulated here.
 */

export type ShipResult = {
  ok: boolean;
  status: string;
  message: string;
  tracking: string | null;
  print: PresentOutcome | null;
  /** The channel already had these units as shipped: nothing new was created. */
  alreadyDone: boolean;
  /** « Mode à blanc »: the route did nothing real (WAREHOUSE_SHIP_LIVE off). */
  shadow?: boolean;
};

/** The marker the channel routes read to answer « à blanc » while the warehouse is not live (lib/warehouseShipGate.ts). */
export const WAREHOUSE_ORIGIN_HEADERS = { "x-resell-origin": "warehouse" } as const;
const JSON_HEADERS = { "content-type": "application/json", ...WAREHOUSE_ORIGIN_HEADERS };
const ORIGIN = { origin: "warehouse" } as const;
type ShadowAnswer = { shadow?: boolean; message?: string };
const shadowResult = (d: ShadowAnswer): ShipResult => ({ ok: true, status: "SHADOW", message: d.message || "Mode à blanc : rien n'a été expédié ni facturé.", tracking: null, print: null, alreadyDone: false, shadow: true });
const numeric = (gid: string | null | undefined) => /(\d+)$/.exec(String(gid ?? ""))?.[1] ?? String(gid ?? "");
const readJson = async <T extends object>(res: Response): Promise<T> => ((await res.json().catch(() => ({}))) ?? {}) as T;
const firstError = (d: LabelResponse, res: Response) => d.error || d.userErrors?.[0]?.message || `Échec (${d.status || res.status}).`;
const fail = (message: string, status = "FAILED", alreadyDone = false): ShipResult => ({ ok: false, status, message, tracking: null, print: null, alreadyDone });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function shipShopify(rows: ShippingRow[]): Promise<ShipResult> {
  const [first] = rows;
  const orderId = numeric(first.orderKey);
  const units = selectionOf(rows).map((s) => ({ lineItemId: numeric(s.lineId), quantity: s.quantity }));
  const awb = rows.find((r) => r.tracking)?.tracking ?? first.gtin ?? "";
  if (!awb) return fail("Ni numéro de colis ni code-barres : impossible de créer l'étiquette.");
  const res = await fetch("/api/fulfill-from-awb", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      ...ORIGIN,
      awb,
      trackingUrl: null,
      shopifyOrderId: orderId,
      shopifyLineItemId: numeric(first.lineRef),
      selectedUnits: units,
      unitSelectionConfirmed: true,
      idempotencyKey: `emballage:SHOPIFY:${rows.map((r) => `${numeric(r.lineRef)}#${r.unitNo}`).sort().join("+")}:${awb.toUpperCase()}`,
      includeLabelData: true,
      allowAlreadyFulfilled: false,
      gtinFulfill: !rows.some((r) => r.tracking),
      notifyCustomer: true,
      scanSessionKey: null,
    }),
  });
  const d = await readJson<LabelResponse & ShadowAnswer>(res);
  if (res.ok && d.shadow) return shadowResult(d);
  if (!res.ok || !d.ok) return fail(firstError(d, res), d.status ?? "FAILED", d.status === "ALREADY_FULFILLED");
  const already = d.status === "ALREADY_FULFILLED";
  const print = d.labelData?.base64 || d.printJobResult ? await presentLabel(d) : null;
  return {
    ok: true,
    status: d.status ?? "FULFILLED",
    message: already ? "Déjà expédiée sur Shopify." : "Expédition enregistrée sur Shopify.",
    tracking: d.trackingNumber ?? null,
    print,
    alreadyDone: already,
  };
}

async function shipGalaxusDirect(rows: ShippingRow[]): Promise<ShipResult> {
  const [first] = rows;
  const awb = rows.find((r) => r.tracking)?.tracking ?? null;
  const res = await fetch("/api/scan-galaxus-direct-label", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...ORIGIN, orderDbId: first.orderKey, ...(awb ? { awb } : {}), includeLabelData: true, allowReprint: false, selection: selectionOf(rows) }),
  });
  const d = await readJson<LabelResponse & ShadowAnswer>(res);
  if (res.ok && d.shadow) return shadowResult(d);
  if (res.status === 409) return fail(d.error || "Déjà expédiée.", "ALREADY_FULFILLED", true);
  if (!res.ok || !d.ok) return fail(firstError(d, res), d.status ?? "FAILED");
  const already = d.status === "ALREADY_FULFILLED";
  const print = already ? null : await presentLabel(d);
  if (!already && d.physicalDeliveryNoteRequired && d.deliveryNoteUrl) window.open(d.deliveryNoteUrl, "_blank", "noopener,noreferrer");
  return {
    ok: true,
    status: d.status ?? "CREATED",
    message: already ? "Déjà expédiée." : `Avis d'expédition envoyé à Galaxus.${d.physicalDeliveryNoteRequired ? " Bon de livraison à mettre dans le colis." : ""}${d.deliveryNoteNotice ? ` ${d.deliveryNoteNotice}` : ""}`,
    tracking: d.trackingNumber ?? null,
    print,
    alreadyDone: already,
  };
}

type DecathlonShipped = ShadowAnswer & { ok?: boolean; error?: string; shipmentId?: string | null; reconciled?: boolean };

async function shipDecathlon(rows: ShippingRow[]): Promise<ShipResult> {
  const [first] = rows;
  const orderId = encodeURIComponent(first.channelOrderId ?? first.orderRef);
  // No carrier number is sent: the route creates the Swiss Post label itself and keeps its number.
  const res = await fetch(`/api/decathlon/orders/${orderId}/ship`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ ...ORIGIN, items: selectionOf(rows) }) });
  const d = await readJson<DecathlonShipped>(res);
  if (res.ok && d.shadow) return shadowResult(d);
  if (!res.ok || !d.ok) {
    const msg = String(d.error ?? "");
    if (/already ship/i.test(msg)) return fail("Déjà expédiée sur Decathlon.", "ALREADY_FULFILLED", true);
    return fail(msg || `Échec (${res.status}).`);
  }
  // The label: CUPS on the packing Mac in the background, the PDF for the browser.
  void fetch(`/api/decathlon/orders/${orderId}/documents/label`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(ORIGIN) }).catch(() => null);
  let print: PresentOutcome | null = null;
  try {
    const r = await fetch(`/api/decathlon/orders/${orderId}/documents/label`, { headers: WAREHOUSE_ORIGIN_HEADERS });
    if (r.ok) print = await presentLabel({ labelData: { base64: await blobToBase64(await r.blob()), mimeType: "application/pdf" }, browserPrintConfig: { enabled: true, widthMm: 62, heightMm: 100, marginMm: 0 } });
  } catch {
    print = null;
  }
  // The packing slip is generated by the marketplace and can take a moment.
  let slipNote = "Bon de livraison pas encore prêt.";
  const slipUrl = `/api/decathlon/orders/${orderId}/documents/packing-slip${d.shipmentId ? `?shipmentId=${encodeURIComponent(String(d.shipmentId))}` : ""}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await fetch(slipUrl, { headers: WAREHOUSE_ORIGIN_HEADERS });
      if (r.ok) {
        const url = URL.createObjectURL(await r.blob());
        const opened = window.open(url, "_blank", "noopener,noreferrer");
        slipNote = opened ? "Bon de livraison à mettre dans le colis." : "Bon de livraison prêt, fenêtre bloquée.";
        setTimeout(() => URL.revokeObjectURL(url), 120_000);
        break;
      }
    } catch {
      // try again
    }
    await sleep(2000);
  }
  return { ok: true, status: "SHIPPED", message: `Expédition enregistrée sur Decathlon. ${slipNote}`, tracking: null, print, alreadyDone: false };
}

/** One customer parcel: the label and the channel's shipping record for the rows of one order. */
export async function shipParcel(rows: ShippingRow[]): Promise<ShipResult> {
  const [first] = rows;
  if (!first) return fail("Colis vide.");
  if (rows.some((r) => r.channel !== first.channel || (r.orderKey ?? r.orderRef) !== (first.orderKey ?? first.orderRef))) return fail("Ce colis mélange plusieurs commandes.");
  try {
    switch (first.channel) {
      case "SHOPIFY":
        return await shipShopify(rows);
      case "GALAXUS_DIRECT":
        return await shipGalaxusDirect(rows);
      case "DECATHLON":
        return await shipDecathlon(rows);
      default:
        return fail(`Canal inconnu : ${first.channel}.`);
    }
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

// ───────────────────────────── Galaxus warehouse cartons ─────────────────────────────

type BoxMatch = {
  ok?: boolean;
  matched?: {
    galaxusOrderId: string;
    galaxusOrderDbId: string;
    galaxusOrderNumber?: string | null;
    orderDate: string;
    lineId: string;
    lineNumber: number;
    unitIndex: number;
    supplierPid: string;
    gtin: string | null;
    productName?: string | null;
    sizeEU?: string | null;
    physicalDeliveryNoteRequired?: boolean;
    shipTo?: { boxKey?: string; label?: string; known?: boolean; summary?: string };
    resolvedVia: string;
  };
  rejected?: { reason?: string };
};

export type BoxAnswer = { ok: true; entry: ScanSessionEntry } | { ok: false; reason: string };

/**
 * Which carton a pair goes into: the scan screen's own route decides (oldest order first, one carton per
 * warehouse), told every pair already in the shared session. The answer is the entry the scan screen would store.
 */
export async function addToBox(scanCode: string, session: ScanSessionEntry[], warehouseUnitId: string | null = null): Promise<BoxAnswer> {
  const res = await fetch("/api/scan-awb/packing-session", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...ORIGIN, scanCode, scanSessionKey: null, session: sessionPayload(session) }),
  });
  const d = await readJson<BoxMatch>(res);
  const m = d.ok ? d.matched : null;
  if (!m) return { ok: false, reason: d.rejected?.reason || `Échec (${res.status}).` };
  return {
    ok: true,
    entry: {
      scannedAt: new Date().toISOString(),
      scanCode,
      galaxusOrderId: m.galaxusOrderId,
      galaxusOrderDbId: m.galaxusOrderDbId,
      galaxusOrderNumber: m.galaxusOrderNumber ?? null,
      orderDate: m.orderDate,
      lineId: m.lineId,
      lineNumber: m.lineNumber,
      unitIndex: m.unitIndex,
      supplierPid: m.supplierPid,
      gtin: m.gtin,
      productName: m.productName ?? null,
      sizeEU: m.sizeEU ?? null,
      physicalDeliveryNoteRequired: Boolean(m.physicalDeliveryNoteRequired),
      shipToSummary: m.shipTo?.summary ?? null,
      shipToKnown: m.shipTo?.known ?? false,
      // The same fallbacks as the scan screen, so both read the same cartons.
      boxKey: m.shipTo?.boxKey ?? "legacy",
      boxLabel: m.shipTo?.label ?? "Unknown warehouse",
      resolvedVia: m.resolvedVia,
      ...(warehouseUnitId ? { warehouseUnitId } : {}),
    },
  };
}

type BoxShipment = { ok?: boolean; error?: string; sourceOrderDbIds?: string[]; trackingNumber?: string | null; ssccUrl?: string | null; packingSlipUrl?: string | null; labelUrl?: string | null };

export type BoxResult = { ok: boolean; message: string; shipments: { orderDbIds: string[]; tracking: string | null }[]; shadow?: boolean };

/**
 * The carton is closed: one shipment, its SSCC, delivery note and Swiss Post label, made by the scan screen's
 * route. Call it straight from the click: the three document tabs are opened before the first wait, or the
 * browser blocks them.
 */
export async function closeBox(units: BoxUnit[], shipLive = true): Promise<BoxResult> {
  const tabs: Window[] = [];
  // « Mode à blanc »: no document will come back, no tab is opened.
  for (let i = 0; i < (shipLive ? 3 : 0); i += 1) {
    try {
      const w = window.open("about:blank", "_blank");
      if (w) {
        try {
          w.opener = null;
        } catch {
          // ignore
        }
        tabs.push(w);
      }
    } catch {
      // ignore
    }
  }
  const show = (url: string) => {
    const tab = tabs.shift();
    try {
      if (tab && !tab.closed) tab.location.href = url;
      else window.open(url, "_blank");
    } catch {
      // ignore
    }
  };
  const closeTabs = () => {
    for (const t of tabs.splice(0)) {
      try {
        t.close();
      } catch {
        // ignore
      }
    }
  };
  try {
    const res = await fetch("/api/scan-awb/packing-session/finalize", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ ...ORIGIN, entries: units.map((u) => ({ galaxusOrderDbId: u.orderDbId, galaxusOrderLineId: u.lineId, unitIndex: u.unitIndex, supplierPid: u.supplierPid, gtin: u.gtin })), scanSessionKey: null }),
    });
    const d = await readJson<ShadowAnswer & { ok?: boolean; error?: string; results?: BoxShipment[] }>(res);
    if (res.ok && d.shadow) {
      closeTabs();
      return { ok: true, message: d.message || "Mode à blanc : rien n'a été expédié ni facturé.", shipments: [], shadow: true };
    }
    const results = Array.isArray(d.results) ? d.results : [];
    const done = results.filter((r) => r.ok);
    for (const r of done) {
      if (r.ssccUrl) show(r.ssccUrl);
      if (r.packingSlipUrl) show(r.packingSlipUrl);
      if (r.labelUrl) show(r.labelUrl);
    }
    closeTabs();
    const shipments = done.map((r) => ({ orderDbIds: r.sourceOrderDbIds ?? [], tracking: r.trackingNumber ?? null }));
    if (res.ok && d.ok && results.length > 0 && done.length === results.length) return { ok: true, message: "Étiquette, SSCC et bon de livraison ouverts.", shipments };
    return { ok: false, message: results.find((r) => !r.ok)?.error || d.error || `Échec (${res.status}).`, shipments };
  } catch (err) {
    closeTabs();
    return { ok: false, message: (err as Error)?.message || "Erreur réseau.", shipments: [] };
  }
}
