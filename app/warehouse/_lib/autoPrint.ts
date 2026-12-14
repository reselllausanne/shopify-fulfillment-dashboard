"use client";

import { blobToBase64 } from "@/app/lib/labelPresent";
import { newOpKey, whPost } from "./api";

/**
 * Automatic printing of what a shipping route made, at the station of this browser.
 *
 * The station's routes (set once on /warehouse/stations) name a printer per kind:
 *   SHIPPING  carrier label and SSCC (label roll)
 *   DOCUMENT  delivery note / packing slip (A4)
 * When a kind has a route, the packing screen hands the PDF to the station queue and the print agent prints it,
 * no click and no tab. Without a route (or when the queue refuses), the caller falls back to the old way
 * (QZ / browser dialog / tab), so nothing is ever lost.
 */

export type AutoPrintKind = "SHIPPING" | "DOCUMENT";

let kinds = new Set<string>();

/** Called by the packing page with the kinds its station prints by itself (config.stationPrintKinds). */
export function setAutoPrintKinds(list: readonly string[] | null | undefined): void {
  kinds = new Set((list ?? []).map((k) => String(k).toUpperCase()));
}

export function autoPrints(kind: AutoPrintKind): boolean {
  return kinds.has(kind);
}

type QueueAnswer = { status?: string; message?: string };

/** Queue a ready-made PDF (base64). True = the station will print it. */
export async function queuePdf(kind: AutoPrintKind, pdfBase64: string, title: string, objectId: string): Promise<boolean> {
  if (!autoPrints(kind) || !pdfBase64) return false;
  try {
    const answer = await whPost<QueueAnswer>("print/file", { opKey: newOpKey("ap"), kind, title, objectId, pdfBase64 }, { silent: true });
    return answer?.status === "QUEUED";
  } catch {
    return false;
  }
}

/** Fetch a document of the app (same origin, PDF) and queue it. True = the station will print it. */
export async function queueUrl(kind: AutoPrintKind, url: string, title: string, objectId: string): Promise<boolean> {
  if (!autoPrints(kind) || !url) return false;
  try {
    const res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return false;
    const blob = await res.blob();
    const base64 = await blobToBase64(blob);
    // Only a PDF goes to a printer (an HTML error page would print as garbage).
    if (!base64.startsWith("JVBERi")) return false;
    return await queuePdf(kind, base64, title, objectId);
  } catch {
    return false;
  }
}
