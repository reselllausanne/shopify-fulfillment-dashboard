"use client";

import { blobToBase64, type LabelResponse } from "@/app/lib/labelPresent";
import { normalizeDirectSelection, packingEntryFromMatch } from "@/app/lib/scanEngine/units";
import type { DirectShipSelection } from "@/app/lib/scanEngine/types";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import { printDoc, printUrl, printWords, type DocKind, type PrintTry } from "./print";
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
  | { kind: "LOCAL"; label: Pick<LabelResponse, "labelData" | "browserPrintConfig">; urls?: string[]; exportInvoice?: string | null }
  | { kind: "DECATHLON"; orderId: string; shipmentId: string | null }
  | { kind: "GALAXUS_WAREHOUSE"; shipmentId: string }
  | { kind: "URLS"; docs: { url: string; doc: DocKind; title: string }[] };

export type ShipResult = {
  ok: boolean;
  status: string;
  message: string;
  tracking: string | null;
  /** How the documents reached paper (or why not), in words. */
  printed: string | null;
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
/** What a refusal of a shipping route means for the person at the table. */
export function refusalWords(status: string | undefined, error: string | undefined): string {
  const e = String(error ?? "").trim();
  switch (status) {
    case "ALREADY_FULFILLED":
      return "Déjà expédiée sur le canal : rien de nouveau.";
    case "CANCELLED":
      return "Commande annulée : ne pas l'expédier.";
    case "BLOCKED_WAREHOUSE_DIRECT_DELIVERY":
      return "Commande en livraison directe StockX (le client la reçoit de StockX) : ne pas l'expédier d'ici.";
    case "RECONCILIATION_REQUIRED":
      return `Une étiquette a peut-être déjà été créée : NE PAS rescanner, vérifier la commande. ${e}`.trim();
    case "SWISS_POST_REJECTED":
      return `La Poste refuse l'adresse : la corriger dans la commande, puis rescanner. ${e}`.trim();
    case "TRACKING_NOT_SWISS_POST":
      return "Pas d'étiquette Poste créée : rien n'est parti (réglage Poste du serveur).";
    case "ALREADY_PROCESSING":
      return "Ce colis est déjà en cours sur un autre poste : attendre quelques secondes.";
    case "NOT_FOUND":
      return "Commande introuvable pour ce code.";
    case "LOCK_TABLE_MISSING":
      return "Serveur pas prêt (verrou) : réessayer dans une minute.";
    default:
      return e || "Échec sans détail.";
  }
}
const fail = (message: string, status = "FAILED", alreadyDone = false): ShipResult => ({ ok: false, status, message, tracking: null, printed: null, alreadyDone, shadow: false, reprint: null });
const shadowed = (what: string, d?: object): ShipResult => ({ ok: true, status: "SHADOW", message: `${SHADOW_WORDS} (${what})${(d as { message?: string } | undefined)?.message ? ` · ${(d as { message: string }).message}` : "."}`, tracking: null, printed: null, alreadyDone: false, shadow: true, reprint: null });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The carrier label of a closed parcel: printed by the server (packing Mac CUPS), else by this station (see print.ts). */
async function presentParcel(d: Pick<LabelResponse, "labelData" | "browserPrintConfig" | "printJobResult">, objectId: string): Promise<PrintTry | null> {
  if (d.printJobResult?.ok === true && d.printJobResult.skipped !== true) return { printed: true, how: "server", note: null };
  if (!d.labelData?.base64) return null;
  return printDoc({ kind: "LABEL", base64: d.labelData.base64, mimeType: d.labelData.mimeType, title: "Étiquette", ref: objectId, config: d.browserPrintConfig });
}
const labelWords = (p: PrintTry | null): string | null => (p ? printWords("Étiquette", p) : null);

const localReprint = (d: LabelResponse): Reprint | null => (d.labelData?.base64 ? { kind: "LOCAL", label: { labelData: d.labelData, browserPrintConfig: d.browserPrintConfig } } : null);

/**
 * When this parcel may print, for labels made several at a time: `ready` once the label is here (resolves when the
 * parcels scanned before have printed), `labelOut` when only slow papers are left (the next parcel need not wait).
 */
export type PrintGate = { ready(): Promise<void>; labelOut(): void };

/** The code each pair of the parcel was scanned with: a carrier number (AWB) or a product barcode (GTIN). */
export type ParcelCode = { key: string; lineRef: string; code: string; via: "AWB" | "GTIN" | "LABEL" | "MANUAL" };

/**
 * Shopify: the code sent as `awb` and the line it belongs to. Both come from the SAME pair: the route resolves the
 * order from the AWB's own line, so a parcel mixing an AWB pair with a second pair must name the AWB pair's line
 * (taking the AWB from one row and the line from another was refused with 409). A scanned AWB comes first, then
 * a row's inbound tracking, then a product barcode (GTIN path: nothing is written as AWB).
 *
 * An article without any of these (Shopify holds some without barcode, sold from our own stock) is still packed:
 * the order line names the parcel by itself (2026-12-30). The route finds the order from that line; the code sent
 * is only a reference, unique to the line, never stored as a parcel number.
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
  const [first] = rows;
  return first ? { awb: `LIGNE${numeric(first.lineRef)}`, lineRef: first.lineRef, gtinFulfill: true, persistAwb: false } : null;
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
  /** Ticked « Express » at the packing desk: Swiss Post A-Post (PRI) whatever the order says. */
  forceExpress?: boolean;
  trackingUrl?: string | null;
  idempotencyKey: string;
  gate?: PrintGate;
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
      ...(p.forceExpress ? { forceExpress: true } : {}),
      notifyCustomer: true,
      scanSessionKey: null,
    }),
  });
  const d = await readJson<LabelResponse & { shadow?: boolean }>(res);
  if (isShadow(d)) return shadowed("Shopify", d);
  if (d.status === "NEEDS_UNIT_SELECTION") return { ...fail(d.error || "Choisir les articles de ce colis.", "NEEDS_UNIT_SELECTION"), needsUnitSelection: true };
  if (!res.ok || !d.ok) return fail(refusalWords(d.status, firstError(d, res)), d.status ?? "FAILED", d.status === "ALREADY_FULFILLED");
  const already = d.status === "ALREADY_FULFILLED";
  await p.gate?.ready();
  const print = await presentParcel(d, `shopify:${p.orderId}`);
  const carrier = (d as { trackingCompany?: string }).trackingCompany;
  // Abroad (Eurosender): the commercial invoice goes in the box for customs.
  const invoice = (d as { exportInvoice?: { base64?: string } | null }).exportInvoice?.base64 ?? null;
  const invoiceWords = invoice
    ? printWords("Facture export (à mettre dans le carton)", await printDoc({ kind: "A4", base64: invoice, title: "Facture export", ref: `shopify:${p.orderId}` }))
    : carrier === "Eurosender" && !already
      ? "Facture export pas reçue d'Eurosender : l'imprimer depuis Eurosender et la mettre dans le carton."
      : null;
  const reprintThis = localReprint(d);
  return {
    ok: true,
    status: d.status ?? "FULFILLED",
    message: already
      ? "Déjà expédiée sur Shopify : aucune nouvelle étiquette."
      : print
        ? `Expédiée sur Shopify${carrier ? ` (${carrier})` : ""}, client prévenu.`
        : "Expédiée sur Shopify, mais l'étiquette manque dans la réponse : la réimprimer depuis la commande.",
    tracking: d.trackingNumber ?? null,
    printed: [labelWords(print), invoiceWords].filter(Boolean).join(" ") || null,
    alreadyDone: already,
    shadow: false,
    reprint: reprintThis && reprintThis.kind === "LOCAL" ? { ...reprintThis, exportInvoice: invoice } : reprintThis,
  };
}

async function shipShopify(rows: ShippingRow[], codes: ParcelCode[], express = false, gate?: PrintGate): Promise<ShipResult> {
  const [first] = rows;
  const anchor = shopifyAnchor(rows, codes);
  if (!anchor) return fail("Aucun article dans ce colis.");
  return fulfillShopify({
    awb: anchor.awb,
    orderId: numeric(first.orderKey),
    lineItemId: numeric(anchor.lineRef),
    selectedUnits: selectionOf(rows).map((s) => ({ lineItemId: numeric(s.lineId), quantity: s.quantity })),
    unitSelectionConfirmed: true,
    gtinFulfill: anchor.gtinFulfill,
    persistAwb: anchor.persistAwb,
    forceExpress: express,
    gate,
    idempotencyKey: `emballage:SHOPIFY:${rows.map((r) => `${numeric(r.lineRef)}#${r.unitNo}`).sort().join("+")}:${anchor.awb.toUpperCase()}`,
  });
}

// ───────────────────────────── Galaxus direct ─────────────────────────────

/** /api/scan-galaxus-direct-label: the Swiss Post label and the partial DELR for the pairs selected, then the delivery note. */
export async function galaxusDirectLabel(p: { orderDbId: string; selection: DirectShipSelection; awb?: string | null; requiresDeliveryNote?: boolean; gate?: PrintGate }): Promise<ShipResult> {
  const selection = normalizeDirectSelection(p.selection);
  const res = await whFetch("/api/scan-galaxus-direct-label", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ orderDbId: p.orderDbId, ...(p.awb ? { awb: p.awb } : {}), includeLabelData: true, allowReprint: false, ...(selection.length ? { selection } : {}) }),
  });
  const d = await readJson<LabelResponse & { shadow?: boolean }>(res);
  if (isShadow(d)) return shadowed("Galaxus direct", d);
  if (res.status === 409) return fail(d.error || "Déjà expédiée.", "ALREADY_FULFILLED", true);
  if (!res.ok || !d.ok) return fail(refusalWords(d.status, firstError(d, res)), d.status ?? "FAILED");
  const already = d.status === "ALREADY_FULFILLED";
  await p.gate?.ready();
  const print = already ? null : await presentParcel(d, `galaxus:${p.orderDbId}`);
  const noteRequired = Boolean(d.physicalDeliveryNoteRequired || p.requiresDeliveryNote);
  let noteWords: string | null = null;
  if (!already && noteRequired) {
    noteWords = d.deliveryNoteUrl
      ? printWords("Bon de livraison (à mettre dans le colis)", await printUrl("A4", d.deliveryNoteUrl, "Bon de livraison", `galaxus:${p.orderDbId}`))
      : "Bon de livraison requis mais pas encore prêt : le réimprimer dans une minute.";
  }
  return {
    ok: true,
    status: d.status ?? "CREATED",
    message: already ? "Déjà expédiée : pas de nouvelle étiquette." : `Avis d'expédition envoyé à Galaxus.${d.deliveryNoteNotice ? ` ${d.deliveryNoteNotice}` : ""}`,
    tracking: d.trackingNumber ?? null,
    printed: [labelWords(print), noteWords].filter(Boolean).join(" ") || null,
    alreadyDone: already,
    shadow: false,
    // Reprinted from this browser only: the route is never asked again (with a selection it would ship the next pair).
    reprint: d.labelData?.base64 ? { kind: "LOCAL", label: { labelData: d.labelData, browserPrintConfig: d.browserPrintConfig }, urls: noteRequired && d.deliveryNoteUrl ? [d.deliveryNoteUrl] : [] } : null,
  };
}

async function shipGalaxusDirect(rows: ShippingRow[], codes: ParcelCode[], gate?: PrintGate): Promise<ShipResult> {
  const [first] = rows;
  const awb = codes.find((c) => c.via === "AWB")?.code ?? rows.find((r) => r.tracking)?.tracking ?? null;
  return galaxusDirectLabel({ orderDbId: String(first.orderKey ?? ""), selection: selectionOf(rows), awb, gate });
}

// ───────────────────────────── Decathlon ─────────────────────────────

type DecathlonShipped = { ok?: boolean; error?: string; shipmentId?: string | null; reconciled?: boolean; shadow?: boolean };

const decathlonLabelPrint = async (orderId: string): Promise<PrintTry | null> => {
  try {
    const r = await whFetch(`/api/decathlon/orders/${orderId}/documents/label`);
    if (r.ok) return await printDoc({ kind: "LABEL", base64: await blobToBase64(await r.blob()), mimeType: "application/pdf", title: "Étiquette Decathlon", ref: `decathlon:${orderId}`, config: { enabled: true, widthMm: 62, heightMm: 100, marginMm: 0 } });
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
        const base64 = await blobToBase64(await r.blob());
        return printWords("Bon de livraison (à mettre dans le colis)", await printDoc({ kind: "A4", base64, mimeType: "application/pdf", title: "Bon de livraison Decathlon", ref: `decathlon:${orderId}` }));
      }
    } catch {
      // try again
    }
    await sleep(2000);
  }
  return "Bon de livraison Decathlon pas encore prêt : le réimprimer dans une minute.";
};

/** /api/decathlon/orders/{id}/ship, then its label and packing slip. No carrier number: the route makes the Swiss Post label. */
export async function decathlonShip(p: { orderRef: string; items: DirectShipSelection; gate?: PrintGate }): Promise<ShipResult> {
  const orderId = encodeURIComponent(p.orderRef);
  const res = await whFetch(`/api/decathlon/orders/${orderId}/ship`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ items: p.items }) });
  const d = await readJson<DecathlonShipped>(res);
  if (isShadow(d)) return shadowed("Decathlon", d);
  if (!res.ok || !d.ok) {
    const msg = String(d.error ?? "");
    if (/already ship/i.test(msg)) return { ...fail("Déjà expédiée sur Decathlon.", "ALREADY_FULFILLED", true), reprint: { kind: "DECATHLON", orderId: p.orderRef, shipmentId: null } };
    return fail(msg || `Échec (${res.status}).`);
  }
  await p.gate?.ready();
  const print = await decathlonLabelPrint(orderId);
  // The slip can take seconds to exist: it does not hold the labels of the next parcels.
  p.gate?.labelOut();
  const slipNote = await decathlonSlip(orderId, d.shipmentId ? String(d.shipmentId) : null);
  return {
    ok: true,
    status: "SHIPPED",
    message: d.reconciled ? "Déjà expédiée côté Decathlon, tableau mis à jour." : "Expédition enregistrée sur Decathlon.",
    tracking: null,
    printed: [print ? labelWords(print) : "Étiquette Decathlon introuvable : la réimprimer.", slipNote].join(" "),
    alreadyDone: Boolean(d.reconciled),
    shadow: false,
    reprint: { kind: "DECATHLON", orderId: p.orderRef, shipmentId: d.shipmentId ? String(d.shipmentId) : null },
  };
}

async function shipDecathlon(rows: ShippingRow[], gate?: PrintGate): Promise<ShipResult> {
  const [first] = rows;
  return decathlonShip({ orderRef: first.channelOrderId ?? first.orderRef, items: selectionOf(rows), gate });
}

/** One customer parcel: the label and the channel's shipping record for the rows of one order (partial or whole). */
/** `express`: the person ticked « Express » (Shopify, Swiss Post A-Post; abroad and other channels unchanged). */
export async function shipParcel(rows: ShippingRow[], codes: ParcelCode[] = [], opts: { express?: boolean; gate?: PrintGate } = {}): Promise<ShipResult> {
  const [first] = rows;
  if (!first) return fail("Colis vide.");
  if (rows.some((r) => r.channel !== first.channel || (r.orderKey ?? r.orderRef) !== (first.orderKey ?? first.orderRef))) return fail("Ce colis mélange plusieurs commandes.");
  try {
    switch (first.channel) {
      case "SHOPIFY":
        return await shipShopify(rows, codes, Boolean(opts.express), opts.gate);
      case "GALAXUS_DIRECT":
        return await shipGalaxusDirect(rows, codes, opts.gate);
      case "DECATHLON":
        return await shipDecathlon(rows, opts.gate);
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
    const print = await presentParcel(d, "return-home");
    return { ok: true, status: d.status ?? "CREATED", message: "Étiquette retour maison créée.", tracking: d.trackingNumber ?? null, printed: labelWords(print), alreadyDone: false, shadow: false, reprint: localReprint(d) };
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
    return { ok: true, status: "REPRINT", message: "Étiquette de l'envoi entrepôt.", tracking: d.trackingNumber ?? null, printed: labelWords(print), alreadyDone: true, shadow: false, reprint: { kind: "GALAXUS_WAREHOUSE", shipmentId } };
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

/** Decathlon documents again (label + packing slip), nothing shipped. */
export async function decathlonReprint(orderRef: string, shipmentId: string | null): Promise<ShipResult> {
  const orderId = encodeURIComponent(orderRef);
  const print = await decathlonLabelPrint(orderId);
  const slipNote = await decathlonSlip(orderId, shipmentId);
  return { ok: Boolean(print), status: "REPRINT", message: print ? "Documents Decathlon." : "Étiquette Decathlon introuvable.", tracking: null, printed: [labelWords(print), slipNote].filter(Boolean).join(" "), alreadyDone: true, shadow: false, reprint: { kind: "DECATHLON", orderId: orderRef, shipmentId } };
}

/** Print again what a closed parcel printed; nothing is shipped again. */
export async function reprint(r: Reprint): Promise<ShipResult> {
  try {
    switch (r.kind) {
      case "LOCAL": {
        const print = await presentParcel(r.label, "reprint");
        const words = [labelWords(print)];
        for (const u of r.urls ?? []) words.push(printWords("Bon de livraison", await printUrl("A4", u, "Bon de livraison", "reprint")));
        if (r.exportInvoice) words.push(printWords("Facture export", await printDoc({ kind: "A4", base64: r.exportInvoice, title: "Facture export", ref: "reprint" })));
        return { ok: true, status: "REPRINT", message: "Réimpression.", tracking: null, printed: words.filter(Boolean).join(" "), alreadyDone: true, shadow: false, reprint: r };
      }
      case "DECATHLON":
        return await decathlonReprint(r.orderId, r.shipmentId);
      case "GALAXUS_WAREHOUSE":
        return await warehouseShipmentLabel(r.shipmentId);
      case "URLS": {
        const words: string[] = [];
        for (const doc of r.docs ?? []) words.push(printWords(doc.title, await printUrl(doc.doc, doc.url, doc.title, "reprint")));
        return { ok: true, status: "REPRINT", message: "Réimpression.", tracking: null, printed: words.join(" "), alreadyDone: true, shadow: false, reprint: r };
      }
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
 * The carton route matches the reserved unit when supplied, otherwise uses its normal scan order.
 */
export async function addToBox(
  scanCode: string,
  session: ScanSessionEntry[],
  warehouseUnitId: string | null = null,
  target: Pick<ShippingRow, "lineRef" | "unitNo"> | null = null
): Promise<BoxAnswer> {
  const res = await whFetch("/api/scan-awb/packing-session", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      scanCode,
      scanSessionKey: null,
      session: sessionPayload(session),
      ...(target ? { galaxusOrderLineId: target.lineRef, galaxusUnitIndex: target.unitNo - 1 } : {}),
    }),
  });
  const d = await readJson<BoxMatch>(res);
  const m = d.ok ? d.matched : null;
  if (!m) return { ok: false, reason: d.rejected?.reason || `Échec (${res.status}).` };
  // The same entry as the scan screen, so both read the same cartons.
  const entry = packingEntryFromMatch(scanCode, m);
  return { ok: true, entry: warehouseUnitId ? { ...entry, warehouseUnitId } : entry };
}

type BoxShipment = { ok?: boolean; error?: string; sourceOrderDbIds?: string[]; trackingNumber?: string | null; ssccUrl?: string | null; packingSlipUrl?: string | null; labelUrl?: string | null };

/** `unprinted`: the papers of the shipment that did not come out. */
export type BoxResult = { ok: boolean; shadow: boolean; message: string; printed: string | null; unprinted?: string[]; shipments: { orderDbIds: string[]; tracking: string | null }[]; documents: { url: string; doc: DocKind; title: string }[] };

/** The carton is closed: one shipment, its SSCC, delivery note and Swiss Post label, made by the scan screen's route, then printed. */
export async function closeBox(units: BoxUnit[]): Promise<BoxResult> {
  try {
    const res = await whFetch("/api/scan-awb/packing-session/finalize", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ entries: units.map((u) => ({ galaxusOrderDbId: u.orderDbId, galaxusOrderLineId: u.lineId, unitIndex: u.unitIndex, supplierPid: u.supplierPid, gtin: u.gtin })), scanSessionKey: null }),
    });
    const d = await readJson<{ ok?: boolean; error?: string; shadow?: boolean; results?: BoxShipment[] }>(res);
    if (isShadow(d)) return { ok: true, shadow: true, message: `${SHADOW_WORDS} (carton Galaxus).`, printed: null, shipments: [], documents: [] };
    const results = Array.isArray(d.results) ? d.results : [];
    const done = results.filter((r) => r.ok);
    const documents: BoxResult["documents"] = [];
    const words: string[] = [];
    const unprinted: string[] = [];
    // SSCC → delivery note → Swiss Post label (warehouse UI order).
    for (const r of done) {
      const ref = `galaxus-box:${(r.sourceOrderDbIds ?? []).join("+") || "carton"}`;
      const docs: [string | null | undefined, DocKind, string][] = [
        [r.ssccUrl, "LABEL", "SSCC"],
        [r.packingSlipUrl, "A4", "Bon de livraison"],
        [r.labelUrl, "LABEL", "Étiquette Poste"],
      ];
      for (const [url, doc, title] of docs) {
        if (!url) continue;
        documents.push({ url, doc, title });
        const paper = await printUrl(doc, url, title, ref);
        words.push(printWords(title, paper));
        if (!paper.printed) unprinted.push(title);
      }
    }
    const shipments = done.map((r) => ({ orderDbIds: r.sourceOrderDbIds ?? [], tracking: r.trackingNumber ?? null }));
    const printed = words.join(" ") || null;
    if (res.ok && d.ok && results.length > 0 && done.length === results.length) return { ok: true, shadow: false, message: "Envoi Galaxus créé.", printed, unprinted, shipments, documents };
    return { ok: false, shadow: false, message: results.find((r) => !r.ok)?.error || d.error || `Échec (${res.status}).`, printed, shipments, documents };
  } catch (err) {
    return { ok: false, shadow: false, message: (err as Error)?.message || "Erreur réseau.", printed: null, shipments: [], documents: [] };
  }
}
