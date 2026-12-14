"use client";

import { blobToBase64, presentLabel, type LabelResponse, type PresentOutcome } from "@/app/lib/labelPresent";
import { normalizeDirectSelection, packingEntryFromMatch } from "@/app/lib/scanEngine/units";
import type { DirectShipSelection } from "@/app/lib/scanEngine/types";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import { autoPrints, queuePdf, queueUrl } from "../_lib/autoPrint";
import { isShadow, SHADOW_WORDS, whFetch } from "./origin";
import { selectionOf, sessionPayload, type BoxUnit, type ScanSessionEntry } from "./pack";

/**
 * "This parcel is closed": the label and the channel's shipping record, through the same routes as the scan
 * screen. Each channel keeps its own route and rules; this file only chooses the route, sends what it needs
 * and shows the label. Nothing here builds a label or touches the stock.
 *
 *   Shopify          /api/fulfill-from-awb (selectedUnits + unitSelectionConfirmed: partial shipment of the lines in the parcel)
 *   Galaxus direct   /api/scan-galaxus-direct-label (selection: partial DELR)
 *   Decathlon        /api/decathlon/orders/{id}/ship (+ its documents)
 *   Galaxus entrepôt /api/scan-awb/packing-session (a pair enters a carton), …/finalize (the carton is closed)
 *   Retour maison    /api/scan-return-to-home
 *
 * Every call carries the warehouse marker (see origin.ts); a `shadow: true` answer means nothing left.
 */

/** How to print the same documents again later, without shipping anything again. */
export type Reprint =
  /** The label as the route sent it (kept in this browser) and the documents that went with it. */
  | { kind: "LOCAL"; label: Pick<LabelResponse, "labelData" | "browserPrintConfig">; urls?: string[] }
  | { kind: "DECATHLON"; orderId: string; shipmentId: string | null }
  | { kind: "GALAXUS_WAREHOUSE"; shipmentId: string }
  | { kind: "URLS"; urls: string[] };

export type ShipResult = {
  ok: boolean;
  status: string;
  message: string;
  tracking: string | null;
  print: PresentOutcome | null;
  /** The channel already had these units as shipped: nothing new was created. */
  alreadyDone: boolean;
  /** The route ran "à blanc" (warehouse shadow mode): nothing left, the parcel stays unshipped. */
  shadow: boolean;
  /** Shopify asks which units go in this parcel (NEEDS_UNIT_SELECTION). */
  needsUnitSelection?: boolean;
  reprint: Reprint | null;
};

const JSON_HEADERS = { "content-type": "application/json" };
const numeric = (gid: string | null | undefined) => /(\d+)$/.exec(String(gid ?? ""))?.[1] ?? String(gid ?? "");
const readJson = async <T extends object>(res: Response): Promise<T> => ((await res.json().catch(() => ({}))) ?? {}) as T;
const firstError = (d: LabelResponse, res: Response) => d.error || d.userErrors?.[0]?.message || `Échec (${d.status || res.status}).`;
const fail = (message: string, status = "FAILED", alreadyDone = false): ShipResult => ({ ok: false, status, message, tracking: null, print: null, alreadyDone, shadow: false, reprint: null });
const shadowed = (what: string, d?: object): ShipResult => ({ ok: true, status: "SHADOW", message: `${SHADOW_WORDS} (${what})${(d as { message?: string } | undefined)?.message ? ` · ${(d as { message: string }).message}` : "."}`, tracking: null, print: null, alreadyDone: false, shadow: true, reprint: null });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * The carrier label of a closed parcel: to the station's label printer when it prints by itself (nothing to click),
 * otherwise the old ladder (server CUPS, QZ, browser dialog).
 */
async function presentParcel(d: Pick<LabelResponse, "labelData" | "browserPrintConfig" | "printJobResult" | "deliveryNotePrintResult">, objectId: string): Promise<PresentOutcome> {
  const serverPrinted = d.printJobResult?.ok === true && d.printJobResult.skipped !== true;
  const isPdf = !d.labelData?.mimeType || String(d.labelData.mimeType).includes("pdf");
  if (!serverPrinted && d.labelData?.base64 && isPdf && (await queuePdf("SHIPPING", d.labelData.base64, "Étiquette d'expédition", objectId))) {
    return { printed: true, how: "queue", note: null };
  }
  return presentLabel(d);
}

const localReprint = (d: LabelResponse): Reprint | null => (d.labelData?.base64 ? { kind: "LOCAL", label: { labelData: d.labelData, browserPrintConfig: d.browserPrintConfig } } : null);

/** The code each pair of the parcel was scanned with: a carrier number (AWB) or a product barcode (GTIN). */
export type ParcelCode = { key: string; lineRef: string; code: string; via: "AWB" | "GTIN" | "LABEL" | "MANUAL" };

/**
 * Shopify: the code sent as `awb` and the line it belongs to. Both come from the SAME pair: the route resolves the
 * order from the AWB's own line, so a parcel mixing an AWB pair with a second pair must name the AWB pair's line
 * (taking the AWB from one row and the line from another was refused with 409). A scanned AWB comes first, then
 * a row's inbound tracking, then a product barcode (GTIN path: nothing is written as AWB).
 */
export function shopifyAnchor(rows: ShippingRow[], codes: ParcelCode[] = []): { awb: string; lineRef: string; gtinFulfill: boolean; persistAwb: boolean } | null {
  const scannedAwb = codes.find((c) => c.via === "AWB" && rows.some((r) => r.key === c.key));
  if (scannedAwb) return { awb: scannedAwb.code, lineRef: scannedAwb.lineRef, gtinFulfill: false, persistAwb: true };
  // The purchase tracking the book knows (maybe another supplier's): it names the line, it is never kept as the StockX AWB.
  const tracked = rows.find((r) => r.tracking);
  if (tracked) return { awb: tracked.tracking!, lineRef: tracked.lineRef, gtinFulfill: false, persistAwb: false };
  const scannedGtin = codes.find((c) => c.via === "GTIN" && rows.some((r) => r.key === c.key));
  if (scannedGtin) return { awb: scannedGtin.code, lineRef: scannedGtin.lineRef, gtinFulfill: true, persistAwb: false };
  const withGtin = rows.find((r) => r.gtin);
  if (withGtin) return { awb: withGtin.gtin!, lineRef: withGtin.lineRef, gtinFulfill: true, persistAwb: false };
  return null;
}

// ───────────────────────────── Shopify ─────────────────────────────

export type ShopifyFulfill = {
  awb: string;
  orderId: string | null;
  lineItemId: string | null;
  selectedUnits: Array<{ lineItemId: string; quantity: number }>;
  unitSelectionConfirmed: boolean;
  gtinFulfill: boolean;
  /** false: the code is not a StockX parcel number, the route never stores it as one. */
  persistAwb?: boolean;
  trackingUrl?: string | null;
  idempotencyKey: string;
};

/** /api/fulfill-from-awb, as /scan sends it (customer notified with the Swiss Post tracking). */
export async function fulfillShopify(p: ShopifyFulfill): Promise<ShipResult> {
  const res = await whFetch("/api/fulfill-from-awb", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      awb: p.awb,
      trackingUrl: p.trackingUrl ?? null,
      shopifyOrderId: p.orderId,
      shopifyLineItemId: p.lineItemId,
      selectedUnits: p.selectedUnits,
      unitSelectionConfirmed: p.unitSelectionConfirmed,
      idempotencyKey: p.idempotencyKey,
      includeLabelData: true,
      allowAlreadyFulfilled: false,
      gtinFulfill: p.gtinFulfill,
      ...(p.persistAwb === false ? { persistAwb: false } : {}),
      notifyCustomer: true,
      scanSessionKey: null,
    }),
  });
  const d = await readJson<LabelResponse & { shadow?: boolean }>(res);
  if (isShadow(d)) return shadowed("Shopify", d);
  if (d.status === "NEEDS_UNIT_SELECTION") return { ...fail(d.error || "Choisir les articles de ce colis.", "NEEDS_UNIT_SELECTION"), needsUnitSelection: true };
  if (!res.ok || !d.ok) return fail(firstError(d, res), d.status ?? "FAILED", d.status === "ALREADY_FULFILLED");
  const already = d.status === "ALREADY_FULFILLED";
  const print = d.labelData?.base64 || d.printJobResult ? await presentParcel(d, `shopify:${p.orderId}`) : null;
  return {
    ok: true,
    status: d.status ?? "FULFILLED",
    message: already ? "Déjà expédiée sur Shopify : aucune nouvelle étiquette." : d.labelData?.base64 || d.printJobResult ? "Expédition enregistrée sur Shopify." : "Expédition enregistrée, étiquette absente de la réponse.",
    tracking: d.trackingNumber ?? null,
    print,
    alreadyDone: already,
    shadow: false,
    reprint: localReprint(d),
  };
}

async function shipShopify(rows: ShippingRow[], codes: ParcelCode[]): Promise<ShipResult> {
  const [first] = rows;
  const anchor = shopifyAnchor(rows, codes);
  if (!anchor) return fail("Ni numéro de colis ni code-barres : impossible de créer l'étiquette.");
  return fulfillShopify({
    awb: anchor.awb,
    orderId: numeric(first.orderKey),
    lineItemId: numeric(anchor.lineRef),
    selectedUnits: selectionOf(rows).map((s) => ({ lineItemId: numeric(s.lineId), quantity: s.quantity })),
    unitSelectionConfirmed: true,
    gtinFulfill: anchor.gtinFulfill,
    persistAwb: anchor.persistAwb,
    idempotencyKey: `emballage:SHOPIFY:${rows.map((r) => `${numeric(r.lineRef)}#${r.unitNo}`).sort().join("+")}:${anchor.awb.toUpperCase()}`,
  });
}

// ───────────────────────────── Galaxus direct ─────────────────────────────

/** /api/scan-galaxus-direct-label: the Swiss Post label and the partial DELR for the pairs selected. */
export async function galaxusDirectLabel(p: { orderDbId: string; selection: DirectShipSelection; awb?: string | null; requiresDeliveryNote?: boolean }): Promise<ShipResult> {
  // The delivery note tab is opened before the first wait (the browser blocks it after) — unless the station prints A4 by itself.
  const noteTab = p.requiresDeliveryNote && !autoPrints("DOCUMENT") ? window.open("", "_blank") : null;
  const closeNote = () => {
    try {
      noteTab?.close();
    } catch {
      // ignore
    }
  };
  const selection = normalizeDirectSelection(p.selection);
  const res = await whFetch("/api/scan-galaxus-direct-label", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ orderDbId: p.orderDbId, ...(p.awb ? { awb: p.awb } : {}), includeLabelData: true, allowReprint: false, ...(selection.length ? { selection } : {}) }),
  });
  const d = await readJson<LabelResponse & { shadow?: boolean }>(res);
  if (isShadow(d)) {
    closeNote();
    return shadowed("Galaxus direct", d);
  }
  if (res.status === 409) {
    closeNote();
    return fail(d.error || "Déjà expédiée.", "ALREADY_FULFILLED", true);
  }
  if (!res.ok || !d.ok) {
    closeNote();
    return fail(firstError(d, res), d.status ?? "FAILED");
  }
  const already = d.status === "ALREADY_FULFILLED";
  const print = already ? null : await presentParcel(d, `galaxus:${p.orderDbId}`);
  const noteRequired = Boolean(d.physicalDeliveryNoteRequired || p.requiresDeliveryNote);
  let noteWords = "";
  if (!already && noteRequired && d.deliveryNoteUrl && (await queueUrl("DOCUMENT", d.deliveryNoteUrl, "Bon de livraison", `galaxus:${p.orderDbId}`))) {
    closeNote();
    noteWords = " Bon de livraison envoyé à l'imprimante A4.";
  } else if (!already && noteRequired && d.deliveryNoteUrl) {
    try {
      if (noteTab && !noteTab.closed) noteTab.location.href = d.deliveryNoteUrl;
      else window.open(d.deliveryNoteUrl, "_blank", "noopener,noreferrer");
      noteWords = " Bon de livraison à mettre dans le colis.";
    } catch {
      noteWords = " Bon de livraison : fenêtre bloquée.";
    }
  } else {
    closeNote();
    if (!already && noteRequired) noteWords = " Bon de livraison requis mais pas encore prêt : le réimprimer.";
  }
  return {
    ok: true,
    status: d.status ?? "CREATED",
    message: already ? "Déjà expédiée : pas de nouvelle étiquette." : `Avis d'expédition envoyé à Galaxus.${noteWords}${d.deliveryNoteNotice ? ` ${d.deliveryNoteNotice}` : ""}`,
    tracking: d.trackingNumber ?? null,
    print,
    alreadyDone: already,
    shadow: false,
    // Reprinted from this browser only: the route is never asked again (with a selection it would ship the next pair).
    reprint: d.labelData?.base64 ? { kind: "LOCAL", label: { labelData: d.labelData, browserPrintConfig: d.browserPrintConfig }, urls: noteRequired && d.deliveryNoteUrl ? [d.deliveryNoteUrl] : [] } : null,
  };
}

async function shipGalaxusDirect(rows: ShippingRow[], codes: ParcelCode[]): Promise<ShipResult> {
  const [first] = rows;
  const awb = codes.find((c) => c.via === "AWB")?.code ?? rows.find((r) => r.tracking)?.tracking ?? null;
  return galaxusDirectLabel({ orderDbId: String(first.orderKey ?? ""), selection: selectionOf(rows), awb });
}

// ───────────────────────────── Decathlon ─────────────────────────────

type DecathlonShipped = { ok?: boolean; error?: string; shipmentId?: string | null; reconciled?: boolean; shadow?: boolean };

const decathlonLabelPrint = async (orderId: string): Promise<PresentOutcome | null> => {
  // The label: the station's label printer when it prints by itself; otherwise CUPS on the packing Mac in the
  // background and the PDF for the browser (never both: one label per parcel).
  const stationPrints = autoPrints("SHIPPING");
  if (!stationPrints) void whFetch(`/api/decathlon/orders/${orderId}/documents/label`, { method: "POST" }).catch(() => null);
  try {
    const r = await whFetch(`/api/decathlon/orders/${orderId}/documents/label`);
    if (r.ok) return await presentParcel({ labelData: { base64: await blobToBase64(await r.blob()), mimeType: "application/pdf" }, browserPrintConfig: { enabled: true, widthMm: 62, heightMm: 100, marginMm: 0 } }, `decathlon:${orderId}`);
  } catch {
    // no stored label
  }
  return null;
};

const decathlonSlip = async (orderId: string, shipmentId: string | null): Promise<string> => {
  // The packing slip is generated by the marketplace and can take a moment.
  const slipUrl = `/api/decathlon/orders/${orderId}/documents/packing-slip${shipmentId ? `?shipmentId=${encodeURIComponent(shipmentId)}` : ""}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await whFetch(slipUrl);
      if (r.ok) {
        const blob = await r.blob();
        if (autoPrints("DOCUMENT") && (await queuePdf("DOCUMENT", await blobToBase64(blob), "Bon de livraison Decathlon", `decathlon:${orderId}`))) {
          return "Bon de livraison envoyé à l'imprimante A4.";
        }
        const url = URL.createObjectURL(blob);
        const opened = window.open(url, "_blank", "noopener,noreferrer");
        setTimeout(() => URL.revokeObjectURL(url), 120_000);
        return opened ? "Bon de livraison à mettre dans le colis." : "Bon de livraison prêt, fenêtre bloquée.";
      }
    } catch {
      // try again
    }
    await sleep(2000);
  }
  return "Bon de livraison pas encore prêt.";
};

/** /api/decathlon/orders/{id}/ship, then its label and packing slip. No carrier number: the route makes the Swiss Post label. */
export async function decathlonShip(p: { orderRef: string; items: DirectShipSelection }): Promise<ShipResult> {
  const orderId = encodeURIComponent(p.orderRef);
  const res = await whFetch(`/api/decathlon/orders/${orderId}/ship`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ items: p.items }) });
  const d = await readJson<DecathlonShipped>(res);
  if (isShadow(d)) return shadowed("Decathlon", d);
  if (!res.ok || !d.ok) {
    const msg = String(d.error ?? "");
    if (/already ship/i.test(msg)) return { ...fail("Déjà expédiée sur Decathlon.", "ALREADY_FULFILLED", true), reprint: { kind: "DECATHLON", orderId: p.orderRef, shipmentId: null } };
    return fail(msg || `Échec (${res.status}).`);
  }
  const print = await decathlonLabelPrint(orderId);
  const slipNote = await decathlonSlip(orderId, d.shipmentId ? String(d.shipmentId) : null);
  return {
    ok: true,
    status: "SHIPPED",
    message: `${d.reconciled ? "Déjà expédiée côté Decathlon, tableau mis à jour." : "Expédition enregistrée sur Decathlon."} ${slipNote}`,
    tracking: null,
    print,
    alreadyDone: Boolean(d.reconciled),
    shadow: false,
    reprint: { kind: "DECATHLON", orderId: p.orderRef, shipmentId: d.shipmentId ? String(d.shipmentId) : null },
  };
}

async function shipDecathlon(rows: ShippingRow[]): Promise<ShipResult> {
  const [first] = rows;
  return decathlonShip({ orderRef: first.channelOrderId ?? first.orderRef, items: selectionOf(rows) });
}

/** One customer parcel: the label and the channel's shipping record for the rows of one order (partial or whole). */
export async function shipParcel(rows: ShippingRow[], codes: ParcelCode[] = []): Promise<ShipResult> {
  const [first] = rows;
  if (!first) return fail("Colis vide.");
  if (rows.some((r) => r.channel !== first.channel || (r.orderKey ?? r.orderRef) !== (first.orderKey ?? first.orderRef))) return fail("Ce colis mélange plusieurs commandes.");
  try {
    switch (first.channel) {
      case "SHOPIFY":
        return await shipShopify(rows, codes);
      case "GALAXUS_DIRECT":
        return await shipGalaxusDirect(rows, codes);
      case "DECATHLON":
        return await shipDecathlon(rows);
      default:
        return fail(`Canal inconnu : ${first.channel}.`);
    }
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

// ───────────────────────────── Return home, warehouse shipments, reprints ─────────────────────────────

/** StockX parcel routed home (inbound for us): the Swiss Post label to the home address. */
export async function returnToHome(code: string): Promise<ShipResult> {
  try {
    const res = await whFetch("/api/scan-return-to-home", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ code, includeLabelData: true }) });
    const d = await readJson<LabelResponse & { shadow?: boolean }>(res);
    if (isShadow(d)) return shadowed("retour maison", d);
    if (!res.ok || !d.ok) return fail(firstError(d, res), d.status ?? "FAILED");
    const print = d.labelData?.base64 || d.printJobResult ? await presentParcel(d, "return-home") : null;
    return { ok: true, status: d.status ?? "CREATED", message: "Étiquette retour maison créée.", tracking: d.trackingNumber ?? null, print, alreadyDone: false, shadow: false, reprint: localReprint(d) };
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

/** The stored label of a Galaxus warehouse shipment already made (read only). */
export async function warehouseShipmentLabel(shipmentId: string): Promise<ShipResult> {
  try {
    const res = await whFetch(`/api/galaxus/warehouse-shipments/${encodeURIComponent(shipmentId)}/label`, { method: "GET", cache: "no-store" });
    const d = await readJson<LabelResponse>(res);
    if (res.status === 404) return fail("Cet envoi entrepôt n'a pas encore d'étiquette.");
    if (!res.ok || !d.ok || !d.labelData?.base64) return fail(firstError(d, res));
    const print = await presentParcel(d, `galaxus-shipment:${shipmentId}`);
    return { ok: true, status: "REPRINT", message: "Étiquette de l'envoi entrepôt affichée.", tracking: d.trackingNumber ?? null, print, alreadyDone: true, shadow: false, reprint: { kind: "GALAXUS_WAREHOUSE", shipmentId } };
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

/** Decathlon documents again (label + packing slip), nothing shipped. */
export async function decathlonReprint(orderRef: string, shipmentId: string | null): Promise<ShipResult> {
  const orderId = encodeURIComponent(orderRef);
  const slipNote = await decathlonSlip(orderId, shipmentId);
  const print = await decathlonLabelPrint(orderId);
  return { ok: Boolean(print), status: "REPRINT", message: print ? `Étiquette Decathlon réimprimée. ${slipNote}` : `Étiquette Decathlon introuvable. ${slipNote}`, tracking: null, print, alreadyDone: true, shadow: false, reprint: { kind: "DECATHLON", orderId: orderRef, shipmentId } };
}

/** Print again what a closed parcel printed; nothing is shipped again. */
export async function reprint(r: Reprint): Promise<ShipResult> {
  try {
    switch (r.kind) {
      case "LOCAL": {
        const print = await presentParcel(r.label, "reprint");
        for (const u of r.urls ?? []) {
          if (!(await queueUrl("DOCUMENT", u, "Bon de livraison", "reprint"))) window.open(u, "_blank", "noopener,noreferrer");
        }
        return { ok: true, status: "REPRINT", message: "Étiquette réimprimée.", tracking: null, print, alreadyDone: true, shadow: false, reprint: r };
      }
      case "DECATHLON":
        return await decathlonReprint(r.orderId, r.shipmentId);
      case "GALAXUS_WAREHOUSE":
        return await warehouseShipmentLabel(r.shipmentId);
      case "URLS":
        for (const u of r.urls) window.open(u, "_blank");
        return { ok: true, status: "REPRINT", message: "Documents rouverts.", tracking: null, print: null, alreadyDone: true, shadow: false, reprint: r };
    }
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

// ───────────────────────────── Galaxus warehouse cartons ─────────────────────────────

type BoxMatch = {
  ok?: boolean;
  matched?: Parameters<typeof packingEntryFromMatch>[1];
  rejected?: { reason?: string };
};

export type BoxAnswer = { ok: true; entry: ScanSessionEntry } | { ok: false; reason: string };

/**
 * Which carton a pair goes into: the scan screen's own route decides (oldest order first, one carton per
 * warehouse), told every pair already in the shared session. The answer is the entry the scan screen would store.
 */
export async function addToBox(scanCode: string, session: ScanSessionEntry[], warehouseUnitId: string | null = null): Promise<BoxAnswer> {
  const res = await whFetch("/api/scan-awb/packing-session", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ scanCode, scanSessionKey: null, session: sessionPayload(session) }),
  });
  const d = await readJson<BoxMatch>(res);
  const m = d.ok ? d.matched : null;
  if (!m) return { ok: false, reason: d.rejected?.reason || `Échec (${res.status}).` };
  // The same entry as the scan screen, so both read the same cartons.
  const entry = packingEntryFromMatch(scanCode, m);
  return { ok: true, entry: warehouseUnitId ? { ...entry, warehouseUnitId } : entry };
}

type BoxShipment = { ok?: boolean; error?: string; sourceOrderDbIds?: string[]; trackingNumber?: string | null; ssccUrl?: string | null; packingSlipUrl?: string | null; labelUrl?: string | null };

export type BoxResult = { ok: boolean; shadow: boolean; message: string; shipments: { orderDbIds: string[]; tracking: string | null }[]; documents: string[] };

/**
 * The carton is closed: one shipment, its SSCC, delivery note and Swiss Post label, made by the scan screen's
 * route. Call it straight from the click: the three document tabs are opened before the first wait, or the
 * browser blocks them.
 */
export async function closeBox(units: BoxUnit[], shipLive = true): Promise<BoxResult> {
  const tabs: Window[] = [];
  // Documents the station prints by itself need no tab: SSCC + Swiss Post label (label roll), delivery note (A4).
  const autoLabels = autoPrints("SHIPPING");
  const autoNote = autoPrints("DOCUMENT");
  const tabsNeeded = (autoLabels ? 0 : 2) + (autoNote ? 0 : 1);
  // « Mode à blanc »: no document will come back, no tab is opened.
  for (let i = 0; i < (shipLive ? tabsNeeded : 0); i += 1) {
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
    const res = await whFetch("/api/scan-awb/packing-session/finalize", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ entries: units.map((u) => ({ galaxusOrderDbId: u.orderDbId, galaxusOrderLineId: u.lineId, unitIndex: u.unitIndex, supplierPid: u.supplierPid, gtin: u.gtin })), scanSessionKey: null }),
    });
    const d = await readJson<{ ok?: boolean; error?: string; shadow?: boolean; results?: BoxShipment[] }>(res);
    if (isShadow(d)) {
      closeTabs();
      return { ok: true, shadow: true, message: `${SHADOW_WORDS} (carton Galaxus).`, shipments: [], documents: [] };
    }
    const results = Array.isArray(d.results) ? d.results : [];
    const done = results.filter((r) => r.ok);
    const documents: string[] = [];
    let queued = 0;
    // SSCC → delivery note → Swiss Post label (warehouse UI order). Each one goes to the station's printer for
    // its kind when it has one; a document the queue does not take opens in a tab as before.
    for (const r of done) {
      const ref = `galaxus-box:${(r.sourceOrderDbIds ?? []).join("+") || "carton"}`;
      const docs: [string | null | undefined, "SHIPPING" | "DOCUMENT", string][] = [
        [r.ssccUrl, "SHIPPING", "SSCC"],
        [r.packingSlipUrl, "DOCUMENT", "Bon de livraison"],
        [r.labelUrl, "SHIPPING", "Étiquette Poste"],
      ];
      for (const [u, kind, title] of docs) {
        if (!u) continue;
        documents.push(u);
        if (await queueUrl(kind, u, title, ref)) queued += 1;
        else show(u);
      }
    }
    closeTabs();
    const shipments = done.map((r) => ({ orderDbIds: r.sourceOrderDbIds ?? [], tracking: r.trackingNumber ?? null }));
    if (res.ok && d.ok && results.length > 0 && done.length === results.length) {
      const message =
        queued === documents.length
          ? "Étiquette, SSCC et bon de livraison envoyés aux imprimantes du poste."
          : queued > 0
            ? "Documents envoyés aux imprimantes ; ceux sans imprimante sont ouverts."
            : "Étiquette, SSCC et bon de livraison ouverts.";
      return { ok: true, shadow: false, message, shipments, documents };
    }
    return { ok: false, shadow: false, message: results.find((r) => !r.ok)?.error || d.error || `Échec (${res.status}).`, shipments, documents };
  } catch (err) {
    closeTabs();
    return { ok: false, shadow: false, message: (err as Error)?.message || "Erreur réseau.", shipments: [], documents: [] };
  }
}
