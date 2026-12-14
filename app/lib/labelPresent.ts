"use client";

import { tryStationAutoPrint } from "@/app/lib/printStationClient";

/**
 * Showing a parcel label to the operator, from any screen. Same ladder as the old scan screen:
 *   1. the server printed it through CUPS (packing Mac, LOCAL_STATION=1): nothing to do;
 *   2. QZ Tray prints it silently when the station is set up;
 *   3. otherwise a browser print dialog sized to the label; failing that, a preview tab.
 */

export type BrowserPrintConfig = { enabled?: boolean; widthMm?: number; heightMm?: number; marginMm?: number };
export type LabelDataPayload = { base64?: string; mimeType?: string; extension?: string };
export type PrintJobClientResult = { ok?: boolean; skipped?: boolean; message?: string; error?: string };

/** What the label and shipping routes answer (Shopify, Galaxus direct, Decathlon documents). */
export type LabelResponse = {
  ok?: boolean;
  status?: string;
  error?: string;
  userErrors?: Array<{ message?: string }>;
  printJobResult?: PrintJobClientResult | null;
  deliveryNotePrintResult?: PrintJobClientResult | null;
  labelData?: LabelDataPayload | null;
  browserPrintConfig?: BrowserPrintConfig;
  orderNumber?: string | null;
  galaxusOrderId?: string | null;
  trackingNumber?: string | null;
  shipmentId?: string | null;
  physicalDeliveryNoteRequired?: boolean;
  deliveryNoteUrl?: string | null;
  deliveryNoteNotice?: string | null;
};

export function toBlobFromBase64(base64: string, mimeType: string): Blob {
  const bytes = atob(base64);
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = bytes.charCodeAt(i);
  return new Blob([out], { type: mimeType });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function openLabelPrintDialog(payload: LabelDataPayload, config?: BrowserPrintConfig): boolean {
  const base64 = String(payload?.base64 || "").trim();
  if (!base64) return false;
  const mimeType = String(payload?.mimeType || "application/pdf");
  const labelUrl = URL.createObjectURL(toBlobFromBase64(base64, mimeType));
  const dim = (v: unknown, fallback: number, min = 1) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : fallback);
  const widthMm = dim(config?.widthMm, 62);
  const heightMm = dim(config?.heightMm, 100);
  const marginMm = dim(config?.marginMm, 0, 0);
  const popup = window.open("", "_blank", "width=540,height=760");
  if (!popup) {
    URL.revokeObjectURL(labelUrl);
    return false;
  }
  const media = mimeType.startsWith("image/")
    ? `<img src="${labelUrl}" alt="Étiquette" style="width:100%;height:100%;object-fit:contain;display:block;" />`
    : `<iframe src="${labelUrl}" title="Étiquette" style="width:100%;height:100%;border:0;" />`;
  popup.document.open();
  popup.document.write(`<!doctype html>
<html><head><meta charset="utf-8" /><title>Étiquette</title>
<style>@page { size: ${widthMm}mm ${heightMm}mm; margin: ${marginMm}mm; } html, body { width: 100%; height: 100%; margin: 0; padding: 0; background: #fff; overflow: hidden; } .page { width: 100%; height: 100%; }</style>
</head><body><div class="page">${media}</div>
<script>
  window.addEventListener("load", function () { setTimeout(function () { window.focus(); window.print(); }, 180); });
  window.addEventListener("afterprint", function () { setTimeout(function () { window.close(); }, 200); });
</script></body></html>`);
  popup.document.close();
  setTimeout(() => URL.revokeObjectURL(labelUrl), 120_000);
  return true;
}

export function openLabelPreview(payload: LabelDataPayload): boolean {
  const base64 = String(payload?.base64 || "").trim();
  if (!base64) return false;
  const labelUrl = URL.createObjectURL(toBlobFromBase64(base64, String(payload?.mimeType || "application/pdf")));
  const popup = window.open(labelUrl, "_blank");
  if (!popup) {
    URL.revokeObjectURL(labelUrl);
    return false;
  }
  setTimeout(() => URL.revokeObjectURL(labelUrl), 120_000);
  return true;
}

/** queue = handed to the warehouse station queue, printed by its agent on the printer routed for the kind. */
export type PresentOutcome = { printed: boolean; how: "cups" | "qz" | "queue" | "browser" | "preview" | "none"; note: string | null };

/** The label reaches paper, one way or another; says which way, or why not. */
export async function presentLabel(r: Pick<LabelResponse, "labelData" | "browserPrintConfig" | "printJobResult" | "deliveryNotePrintResult">, opts: { browserPrint?: boolean } = {}): Promise<PresentOutcome> {
  const notes: string[] = [];
  const dn = r.deliveryNotePrintResult;
  if (dn && !dn.ok && !dn.skipped) notes.push(`Bon de livraison non imprimé : ${dn.error || dn.message || "erreur"}.`);
  if (r.printJobResult?.ok === true && r.printJobResult.skipped !== true) return { printed: true, how: "cups", note: notes.join(" ") || null };
  if (!r.labelData?.base64) return { printed: false, how: "none", note: [...notes, "Pas d'étiquette dans la réponse."].join(" ") };
  const ext = String(r.labelData.mimeType || "").includes("png") ? "png" : "pdf";
  try {
    const qz = await tryStationAutoPrint({ matchCertainty: "certain", job: { base64: r.labelData.base64, extension: ext, jobName: "expedition-label", copies: 1 } });
    if (qz.ok) return { printed: true, how: "qz", note: notes.join(" ") || null };
  } catch {
    // QZ is optional: the browser dialog follows.
  }
  const browserPrint = opts.browserPrint ?? true;
  const opened = browserPrint ? openLabelPrintDialog(r.labelData, r.browserPrintConfig) : openLabelPreview(r.labelData);
  if (!opened) return { printed: false, how: "none", note: [...notes, "Fenêtre bloquée : autoriser les fenêtres surgissantes pour cette page, puis réimprimer."].join(" ") };
  return { printed: true, how: browserPrint ? "browser" : "preview", note: notes.join(" ") || null };
}
