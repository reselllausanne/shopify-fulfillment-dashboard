"use client";

import { useSyncExternalStore } from "react";
import { blobToBase64, openLabelPrintDialog, toBlobFromBase64, type BrowserPrintConfig } from "@/app/lib/labelPresent";
import { findA4Printer, listQzPrinters, loadPrintStationConfig, qzPrintPdfOnPrinter, tryStationAutoPrint } from "@/app/lib/printStationClient";
import { askAgain } from "../_lib/again";
import { autoPrints, queuePdf } from "../_lib/autoPrint";
import { whFetch } from "./origin";

/**
 * Every document of a parcel reaches paper without a click when it can:
 *   1. the station queue of the warehouse (when /warehouse/stations routes the kind to a printer);
 *   2. QZ Tray on this computer: the label printer set up for labels, the A4 printer chosen on this desk;
 *   3. a print window (only works right after a scan: the browser blocks the rest);
 *   4. otherwise the document waits in « À imprimer » with the reason, one click prints it. Nothing is lost.
 */

export type DocKind = "LABEL" | "A4";
export type PrintHow = "server" | "queue" | "qz" | "popup" | "tray";
export type PrintTry = { printed: boolean; how: PrintHow; note: string | null };

const A4_KEY = "resell.emballage.a4Printer.v1";
const LABEL_SIZE_KEY = "resell.emballage.labelSize.v1";

/** The labels on the roll of this desk's label printer. Every label is printed at exactly this size. */
export type LabelRoll = { widthMm: number; heightMm: number };
export const LABEL_ROLLS: Array<LabelRoll & { name: string }> = [
  { name: "102 × 152 mm (4×6 pouces)", widthMm: 102, heightMm: 152 },
  { name: "100 × 150 mm", widthMm: 100, heightMm: 150 },
  { name: "105 × 148 mm (A6)", widthMm: 105, heightMm: 148 },
  { name: "102 × 127 mm (4×5 pouces)", widthMm: 102, heightMm: 127 },
  { name: "102 × 102 mm", widthMm: 102, heightMm: 102 },
];

export function loadLabelRoll(): LabelRoll {
  try {
    const v = JSON.parse(window.localStorage.getItem(LABEL_SIZE_KEY) ?? "null") as LabelRoll | null;
    if (v && v.widthMm > 20 && v.heightMm > 20) return { widthMm: v.widthMm, heightMm: v.heightMm };
  } catch {
    // default below
  }
  return { widthMm: LABEL_ROLLS[0].widthMm, heightMm: LABEL_ROLLS[0].heightMm };
}

export function saveLabelRoll(roll: LabelRoll): void {
  try {
    window.localStorage.setItem(LABEL_SIZE_KEY, JSON.stringify(roll));
  } catch {
    // private mode
  }
}

/**
 * The label as one page of exactly the roll's size: Eurosender's office page cut to the label,
 * La Poste's landscape label turned along the roll, everything centred. A PDF it cannot read is kept as is.
 */
export async function fitToRoll(base64: string, roll: LabelRoll = loadLabelRoll()): Promise<string> {
  try {
    const { fitLabelPdf, base64ToBytes, bytesToBase64, eurosenderLabelBox } = await import("@/lib/labelFit");
    const { PDFDocument } = await import("pdf-lib");
    const bytes = base64ToBytes(base64);
    const first = (await PDFDocument.load(bytes, { ignoreEncryption: true })).getPage(0).getSize();
    return bytesToBase64(await fitLabelPdf(bytes, roll, { crop: eurosenderLabelBox(first.width, first.height) }));
  } catch {
    return base64;
  }
}
const TRAY_KEY = "resell.emballage.toPrint.v1";

export function loadA4Printer(): string {
  try {
    return window.localStorage.getItem(A4_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveA4Printer(name: string): void {
  try {
    if (name) window.localStorage.setItem(A4_KEY, name);
    else window.localStorage.removeItem(A4_KEY);
  } catch {
    // private mode: the choice lasts this page only
  }
}

export { listQzPrinters };

/** The label printer set up for this browser (the /scan print station), when it prints by itself. */
export function labelPrinterName(): string | null {
  const c = loadPrintStationConfig();
  const on = (c.autoPrintEnabled || c.autoPrintOnCertainMatch) && c.silentPrintValidated;
  return on && c.printerName ? c.printerName : null;
}

const REASONS: Record<string, string> = {
  off: "impression automatique des étiquettes pas activée sur ce poste",
  disabled: "impression automatique des étiquettes pas activée sur ce poste",
  silent_not_validated: "imprimante d'étiquettes pas encore testée sur ce poste",
  no_printer: "aucune imprimante choisie",
  qz_not_connected: "QZ Tray n'est pas ouvert sur cet ordinateur",
  printer_not_found: "imprimante introuvable (éteinte ou débranchée ?)",
};
const why = (code: string | undefined) => (code ? REASONS[code] ?? code : "raison inconnue");

// ───────────────────────────── « À imprimer » ─────────────────────────────

export type PendingDoc = { id: string; at: number; title: string; ref: string; kind: DocKind; base64: string; mimeType: string; reason: string; config?: BrowserPrintConfig };

let tray: PendingDoc[] = [];
let loaded = false;
const listeners = new Set<() => void>();
const EMPTY: PendingDoc[] = [];

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    tray = JSON.parse(window.localStorage.getItem(TRAY_KEY) ?? "[]") as PendingDoc[];
  } catch {
    tray = [];
  }
}

function save(next: PendingDoc[]) {
  tray = next.slice(0, 20);
  try {
    window.localStorage.setItem(TRAY_KEY, JSON.stringify(tray));
  } catch {
    // too heavy for the storage: kept in this page only
  }
  for (const l of listeners) l();
}

export function usePendingDocs(): PendingDoc[] {
  return useSyncExternalStore(
    (cb) => {
      load();
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => {
      load();
      return tray;
    },
    () => EMPTY
  );
}

export function dismissPending(id: string): void {
  save(tray.filter((d) => d.id !== id));
}

function park(doc: Omit<PendingDoc, "id" | "at">): void {
  load();
  save([{ ...doc, id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: Date.now() }, ...tray]);
}

function openDoc(d: Pick<PendingDoc, "kind" | "base64" | "mimeType" | "config">): boolean {
  // A PDF label is already the roll's size (fitToRoll): opened as is, the PDF viewer prints it page for page.
  if (d.kind === "LABEL" && !(d.mimeType || "application/pdf").includes("pdf")) return openLabelPrintDialog({ base64: d.base64, mimeType: d.mimeType }, d.config);
  const url = URL.createObjectURL(toBlobFromBase64(d.base64, d.mimeType || "application/pdf"));
  const w = window.open(url, "_blank");
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
  return Boolean(w);
}

/** « Imprimer » on a waiting document: tried again on the printers, else a print window (a click: never blocked). */
export async function printPending(d: PendingDoc): Promise<PrintTry> {
  const r = await printDoc({ ...d, park: false });
  if (r.printed) {
    dismissPending(d.id);
    return r;
  }
  if (openDoc(d)) {
    dismissPending(d.id);
    return { printed: true, how: "popup", note: null };
  }
  return { printed: false, how: "tray", note: "Fenêtre bloquée : autoriser les fenêtres pour ce site." };
}

// ───────────────────────────── Printing ─────────────────────────────

export async function printDoc(d: {
  kind: DocKind;
  base64: string;
  mimeType?: string;
  title: string;
  ref: string;
  config?: BrowserPrintConfig;
  /** false: never parked (the caller handles the failure). */
  park?: boolean;
}): Promise<PrintTry> {
  const mimeType = d.mimeType || "application/pdf";
  const isPdf = mimeType.includes("pdf");
  const notes: string[] = [];
  const roll = loadLabelRoll();
  if (d.kind === "LABEL" && isPdf) d = { ...d, base64: await fitToRoll(d.base64, roll), config: { ...d.config, widthMm: roll.widthMm, heightMm: roll.heightMm, marginMm: 0 } };
  if (isPdf && (await queuePdf(d.kind === "LABEL" ? "SHIPPING" : "DOCUMENT", d.base64, d.title, d.ref))) return { printed: true, how: "queue", note: null };
  if (d.kind === "LABEL") {
    try {
      // The roll's exact size is sent to the printer (not the driver's default paper, often A4/Letter).
      const station = loadPrintStationConfig();
      const config = isPdf
        ? { ...station, useDriverPaperSize: false, labelWidthMm: roll.widthMm, labelHeightMm: roll.heightMm, orientation: "portrait" as const, scaleContent: true, marginTopMm: 0, marginRightMm: 0, marginBottomMm: 0, marginLeftMm: 0, dpi: null }
        : station;
      const r = await tryStationAutoPrint({ matchCertainty: "certain", config, job: { base64: d.base64, extension: mimeType.includes("png") ? "png" : "pdf", jobName: d.title, copies: 1 } });
      if (r.ok) return { printed: true, how: "qz", note: null };
      notes.push(`Étiquette : ${why(r.reason === "qz_error" ? r.error : r.reason)}`);
    } catch (err) {
      notes.push(`Étiquette : ${(err as Error)?.message || "QZ Tray en erreur"}`);
    }
  } else {
    // Nobody chose an A4 printer here, or the chosen one is gone: this computer's Canon is taken, and remembered.
    const chosen = loadA4Printer();
    let r = chosen ? await qzPrintPdfOnPrinter(chosen, d.base64) : { ok: false, error: "no_printer" };
    if (!r.ok && (r.error === "no_printer" || r.error === "printer_not_found")) {
      const found = await findA4Printer();
      if (found && found !== chosen) {
        r = await qzPrintPdfOnPrinter(found, d.base64);
        if (r.ok) saveA4Printer(found);
      }
    }
    if (r.ok) return { printed: true, how: "qz", note: null };
    notes.push(`A4 : ${why(r.error)}`);
  }
  if (d.park === false) return { printed: false, how: "tray", note: notes.join(" · ") };
  if (openDoc({ kind: d.kind, base64: d.base64, mimeType, config: d.config })) return { printed: true, how: "popup", note: notes.join(" · ") || null };
  park({ title: d.title, ref: d.ref, kind: d.kind, base64: d.base64, mimeType, reason: notes.join(" · ") || "fenêtre bloquée", config: d.config });
  return { printed: false, how: "tray", note: `${d.title} dans « À imprimer » (${notes.join(" · ") || "fenêtre bloquée"}).` };
}

/** A document of the app (same origin): fetched, then printed like any other. */
export async function printUrl(kind: DocKind, url: string, title: string, ref: string): Promise<PrintTry> {
  try {
    const res = await askAgain(() => whFetch(url, { credentials: "same-origin", cache: "no-store" }));
    if (!res.ok) return { printed: false, how: "tray", note: `${title} : introuvable (${res.status}).` };
    const blob = await res.blob();
    const base64 = await blobToBase64(blob);
    if (!base64.startsWith("JVBERi")) return { printed: false, how: "tray", note: `${title} : pas un PDF.` };
    return await printDoc({ kind, base64, mimeType: "application/pdf", title, ref });
  } catch (err) {
    return { printed: false, how: "tray", note: `${title} : ${(err as Error)?.message || "erreur réseau"}.` };
  }
}

/** The station prints this kind by itself (warehouse queue or QZ ready). */
export function printsAlone(kind: DocKind): boolean {
  if (autoPrints(kind === "LABEL" ? "SHIPPING" : "DOCUMENT")) return true;
  return kind === "LABEL" ? Boolean(labelPrinterName()) : Boolean(loadA4Printer());
}

/** Words for one printed document. */
export function printWords(title: string, r: PrintTry): string {
  if (!r.printed) return r.note ?? `${title} non imprimé.`;
  const how = r.how === "popup" ? "fenêtre d'impression ouverte" : r.how === "server" ? "imprimé" : "imprimé";
  return `${title} : ${how}.${r.note && r.how === "popup" ? ` (${r.note})` : ""}`;
}
