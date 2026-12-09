"use client";

import { blobToBase64, presentLabel, type LabelResponse, type PresentOutcome } from "@/app/lib/labelPresent";
import type { ShippingRow } from "@/lib/warehouse/shipping";

/**
 * "This parcel leaves now": the label and the channel's shipping record, from the shipping screen, through
 * the same routes the old screens use. Each channel keeps its own route and rules; this file only chooses
 * the route from the row, sends what it needs, and shows the label. Nothing here touches the stock.
 */

export type ShipResult = {
  ok: boolean;
  status: string;
  message: string;
  tracking: string | null;
  shipmentId: string | null;
  print: PresentOutcome | null;
  /** The channel already had this unit as shipped: nothing new was created. */
  alreadyDone: boolean;
  /** Units of the line this gesture shipped (a Galaxus warehouse line leaves whole). */
  units: number;
};

const JSON_HEADERS = { "content-type": "application/json" };
const numeric = (gid: string | null | undefined) => /(\d+)$/.exec(String(gid ?? ""))?.[1] ?? String(gid ?? "");
const readJson = async <T extends object>(res: Response): Promise<T> => ((await res.json().catch(() => ({}))) ?? {}) as T;
const firstError = (d: LabelResponse, res: Response) => d.error || d.userErrors?.[0]?.message || `Échec (${d.status || res.status}).`;
const fail = (message: string, status = "FAILED", alreadyDone = false): ShipResult => ({ ok: false, status, message, tracking: null, shipmentId: null, print: null, alreadyDone, units: 0 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function shipShopify(row: ShippingRow): Promise<ShipResult> {
  const orderId = numeric(row.orderKey);
  const lineId = numeric(row.lineRef);
  const awb = row.tracking ?? row.gtin ?? "";
  if (!awb) return fail("Ni numéro de colis ni code-barres : impossible de créer l'étiquette.");
  const res = await fetch("/api/fulfill-from-awb", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      awb,
      trackingUrl: null,
      shopifyOrderId: orderId,
      shopifyLineItemId: lineId,
      selectedUnits: [{ lineItemId: lineId, quantity: 1 }],
      unitSelectionConfirmed: true,
      idempotencyKey: `expedition:${row.channel}:${lineId}:${row.unitNo}:${awb.toUpperCase()}`,
      includeLabelData: true,
      allowAlreadyFulfilled: false,
      gtinFulfill: !row.tracking,
      notifyCustomer: true,
      scanSessionKey: null,
    }),
  });
  const d = await readJson<LabelResponse>(res);
  if (d.status === "NEEDS_UNIT_SELECTION") return fail(d.error || "Le choix des unités est demandé pour cette commande : la traiter depuis l'ancien écran Étiquettes colis.", d.status);
  if (!res.ok || !d.ok) return fail(firstError(d, res), d.status ?? "FAILED", d.status === "ALREADY_FULFILLED");
  const already = d.status === "ALREADY_FULFILLED";
  const print = d.labelData?.base64 || d.printJobResult ? await presentLabel(d) : null;
  return {
    ok: true,
    status: d.status ?? "FULFILLED",
    message: already ? "Commande déjà expédiée côté Shopify : aucune nouvelle étiquette." : "Étiquette créée, expédition enregistrée sur Shopify, client prévenu.",
    tracking: d.trackingNumber ?? null,
    shipmentId: null,
    print,
    alreadyDone: already,
    units: 1,
  };
}

async function shipGalaxusDirect(row: ShippingRow): Promise<ShipResult> {
  const res = await fetch("/api/scan-galaxus-direct-label", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ orderDbId: row.orderKey, ...(row.tracking ? { awb: row.tracking } : {}), includeLabelData: true, allowReprint: false, selection: [{ lineId: row.lineRef, quantity: 1 }] }),
  });
  const d = await readJson<LabelResponse>(res);
  if (res.status === 409) return fail(d.error || "Déjà expédiée : le DELR est parti.", "ALREADY_FULFILLED", true);
  if (!res.ok || !d.ok) return fail(firstError(d, res), d.status ?? "FAILED");
  const already = d.status === "ALREADY_FULFILLED";
  const print = already ? null : await presentLabel(d);
  if (!already && d.physicalDeliveryNoteRequired && d.deliveryNoteUrl) window.open(d.deliveryNoteUrl, "_blank", "noopener,noreferrer");
  return {
    ok: true,
    status: d.status ?? "CREATED",
    message: already
      ? "Déjà expédiée : aucune nouvelle étiquette."
      : `Étiquette créée${d.trackingNumber ? ` (${d.trackingNumber})` : ""}, DELR en cours.${d.physicalDeliveryNoteRequired ? " Bon de livraison papier à mettre dans le colis." : ""}${d.deliveryNoteNotice ? ` ${d.deliveryNoteNotice}` : ""}`,
    tracking: d.trackingNumber ?? null,
    shipmentId: d.shipmentId ?? null,
    print,
    alreadyDone: already,
    units: 1,
  };
}

type WarehouseShipped = { ok?: boolean; status?: string; error?: string; shipmentId?: string | null; trackingNumber?: string | null; labelUrl?: string | null; delrStatus?: string | null };

/** A Galaxus warehouse line leaves whole: shipment, Swiss Post label and DELR in one go. */
async function shipGalaxusWarehouse(row: ShippingRow): Promise<ShipResult> {
  const res = await fetch(`/api/galaxus/orders/${encodeURIComponent(row.orderKey ?? "")}/lines/${encodeURIComponent(row.lineRef)}/warehouse-shipped`, { method: "POST" });
  const d = await readJson<WarehouseShipped>(res);
  if (res.status === 409) return fail(d.error || "Ligne déjà marquée expédiée.", "ALREADY_FULFILLED", true);
  if (!res.ok || !d.ok) return fail(d.error || `Échec (${res.status}).`, d.status ?? "FAILED");
  let print: PresentOutcome | null = null;
  if (d.labelUrl) {
    try {
      const r = await fetch(d.labelUrl);
      if (r.ok) print = await presentLabel({ labelData: { base64: await blobToBase64(await r.blob()), mimeType: r.headers.get("content-type") || "application/pdf" } });
    } catch {
      print = { printed: false, how: "none", note: "Étiquette créée mais pas récupérée : la réimprimer depuis la fiche d'expédition." };
    }
  }
  return {
    ok: true,
    status: d.status ?? "CREATED",
    message: `Expédition créée pour toute la ligne${d.trackingNumber ? ` (${d.trackingNumber})` : ""} ; DELR : ${d.delrStatus ?? "en cours"}.`,
    tracking: d.trackingNumber ?? null,
    shipmentId: d.shipmentId ?? null,
    print,
    alreadyDone: false,
    units: Math.max(1, row.unitCount - row.unitNo + 1),
  };
}

type DecathlonShipped = { ok?: boolean; error?: string; shipmentId?: string | null; reconciled?: boolean };

async function shipDecathlon(row: ShippingRow): Promise<ShipResult> {
  const orderId = encodeURIComponent(row.channelOrderId ?? row.orderRef);
  // No carrier number is sent: the route creates the Swiss Post label itself and keeps its number.
  const res = await fetch(`/api/decathlon/orders/${orderId}/ship`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ items: [{ lineId: row.lineRef, quantity: 1 }] }),
  });
  const d = await readJson<DecathlonShipped>(res);
  if (!res.ok || !d.ok) {
    const msg = String(d.error ?? "");
    if (/already ship/i.test(msg)) return fail("Déjà expédiée côté Decathlon.", "ALREADY_FULFILLED", true);
    return fail(msg || `Échec (${res.status}).`);
  }
  // The label: CUPS on the packing Mac in the background, the PDF for the browser.
  void fetch(`/api/decathlon/orders/${orderId}/documents/label`, { method: "POST" }).catch(() => null);
  let print: PresentOutcome | null = null;
  try {
    const r = await fetch(`/api/decathlon/orders/${orderId}/documents/label`);
    if (r.ok) print = await presentLabel({ labelData: { base64: await blobToBase64(await r.blob()), mimeType: "application/pdf" }, browserPrintConfig: { enabled: true, widthMm: 62, heightMm: 100, marginMm: 0 } });
  } catch {
    print = null;
  }
  // The packing slip is generated by the marketplace and can take a moment.
  let slipNote = "Bon de livraison pas encore prêt : le réimprimer dans un instant.";
  const slipUrl = `/api/decathlon/orders/${orderId}/documents/packing-slip${d.shipmentId ? `?shipmentId=${encodeURIComponent(String(d.shipmentId))}` : ""}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await fetch(slipUrl);
      if (r.ok) {
        const url = URL.createObjectURL(await r.blob());
        const opened = window.open(url, "_blank", "noopener,noreferrer");
        slipNote = opened ? "Bon de livraison ouvert dans un onglet : le mettre dans le colis." : "Bon de livraison prêt mais fenêtre bloquée : l'ouvrir depuis la fiche.";
        setTimeout(() => URL.revokeObjectURL(url), 120_000);
        break;
      }
    } catch {
      // try again
    }
    await sleep(2000);
  }
  return {
    ok: true,
    status: "SHIPPED",
    message: `Expédition Decathlon enregistrée${d.reconciled ? " (Mirakl l'était déjà)" : ""}. ${slipNote}`,
    tracking: null,
    shipmentId: d.shipmentId ?? null,
    print,
    alreadyDone: false,
    units: 1,
  };
}

/** Label plus the channel's shipping record for one row, through the route of its channel. */
export async function shipRow(row: ShippingRow): Promise<ShipResult> {
  try {
    switch (row.channel) {
      case "SHOPIFY":
        return await shipShopify(row);
      case "GALAXUS_DIRECT":
        return await shipGalaxusDirect(row);
      case "GALAXUS_WAREHOUSE":
        return await shipGalaxusWarehouse(row);
      case "DECATHLON":
        return await shipDecathlon(row);
      default:
        return fail(`Canal inconnu : ${row.channel}.`);
    }
  } catch (err) {
    return fail((err as Error)?.message || "Erreur réseau.");
  }
}

/** The book learns the label exists; the channel will confirm the departure on its next reading. */
export async function markLabelled(row: ShippingRow, r: ShipResult): Promise<{ ok: boolean; error?: string }> {
  const whole = r.units > 1;
  const res = await fetch("/api/orderbook/mark", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      channel: row.channel,
      lineRef: row.lineRef,
      ...(whole ? { quantity: r.units } : { unitIndex: row.unitNo - 1 }),
      state: "LABELLED",
      source: "SCAN",
      outTracking: r.tracking,
      note: r.alreadyDone ? "Déjà expédiée côté canal, constaté depuis Expédition." : "Étiquette créée depuis Expédition.",
    }),
  });
  const d = await readJson<{ ok?: boolean; error?: string }>(res);
  return res.ok && d.ok ? { ok: true } : { ok: false, error: d.error || `Carnet non mis à jour (${res.status}).` };
}
