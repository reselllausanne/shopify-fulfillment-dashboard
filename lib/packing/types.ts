/**
 * Open cartons shared by every packing station (the server side of the packing session).
 *
 * Pure types and helpers, no I/O: imported by the API routes, the browser store and the two screens that pack
 * (/scan and the warehouse Emballage desk).
 */

/** The channel of the Galaxus warehouse cartons (one carton per delivery site, pairs of many orders). */
export const GALAXUS_BOX_CHANNEL = "GALAXUS_WAREHOUSE";

/** Where the browser keeps its copy of this station's open cartons: an offline cache, never the truth. */
export const PACKING_SESSION_STORAGE_KEY = "scan.packingSession.entries.v1";

/** One pair in an open carton, exactly as app/scan/page.tsx stores it (PackingSessionEntry). */
export type PackingSessionEntry = {
  scannedAt: string;
  scanCode: string;
  galaxusOrderId: string;
  galaxusOrderDbId: string;
  galaxusOrderNumber: string | null;
  orderDate: string;
  lineId: string;
  lineNumber: number;
  unitIndex: number;
  supplierPid: string;
  gtin: string | null;
  productName: string | null;
  sizeEU: string | null;
  physicalDeliveryNoteRequired: boolean;
  shipToSummary?: string | null;
  shipToKnown?: boolean;
  /** Carton id (the Galaxus site). Missing on entries saved before the cartons were split. */
  boxKey?: string;
  boxLabel?: string;
  resolvedVia: string;
  /** The shelf pair whose own label was scanned at the packing desk (the scan screen leaves it out). */
  warehouseUnitId?: string | null;
  /** The label barcode as it was scanned; with warehouseUnitId, held by one open carton only. */
  labelCode?: string | null;
  /** Set by the shared session: the row on the server. Absent while the entry only exists in this browser. */
  serverId?: string;
  /** Set only on a pair of ANOTHER station's carton (never on this station's own): who holds it. */
  station?: string;
  stationLabel?: string;
};

export type PackingStation = { id: string; label: string };

/** A pair of an open carton as the server lists it. */
export type SharedCartonEntry = {
  id: string;
  cartonId: string;
  cartonLabel: string;
  boxKey: string;
  /** The station the carton belongs to. */
  station: string;
  stationLabel: string;
  addedBy: string;
  addedAt: string;
  channel: string;
  lineRef: string;
  unitIndex: number;
  unitId: string | null;
  labelCode: string | null;
  entry: PackingSessionEntry;
};

/** Why the server refused a pair: someone's open carton already holds it. */
export type PackingConflict = {
  /** UNIT: the same shelf pair. LABEL: the same label barcode. LINE_UNIT: the same unit of the same order line. */
  kind: "UNIT" | "LABEL" | "LINE_UNIT";
  cartonId: string;
  cartonLabel: string;
  station: string;
  stationLabel: string;
  /** True when the pair is already in this very carton (a repeated scan). */
  sameCarton: boolean;
  message: string;
};

export type PackingUnitRef = { id?: string; channel?: string; lineRef?: string; unitIndex?: number };

/** A pair identifies itself in a session by its order line and its position in the line. */
export const entryRefKey = (e: { lineId: string; unitIndex: number }): string => `${e.lineId}:${e.unitIndex}`;

const norm = (v: unknown): string => String(v ?? "").trim();

/**
 * The columns the server keeps next to the entry, read from the entry itself. The one place that decides which
 * fields are unique among open cartons.
 */
export function entryColumns(entry: PackingSessionEntry): {
  channel: string;
  orderKey: string;
  lineRef: string;
  unitIndex: number;
  unitId: string | null;
  labelCode: string | null;
} {
  return {
    channel: GALAXUS_BOX_CHANNEL,
    orderKey: norm(entry.galaxusOrderDbId),
    lineRef: norm(entry.lineId),
    unitIndex: Math.max(0, Math.floor(Number(entry.unitIndex) || 0)),
    unitId: norm(entry.warehouseUnitId) || null,
    labelCode: norm(entry.labelCode) || null,
  };
}

/** The words of a refusal, for the packing desk (French) and the scan screen (English). */
export function conflictMessage(c: Pick<PackingConflict, "cartonLabel" | "stationLabel" | "sameCarton" | "kind">, lang: "fr" | "en" = "fr"): string {
  const where = lang === "fr" ? `le carton « ${c.cartonLabel} » du poste « ${c.stationLabel} »` : `box "${c.cartonLabel}" of station "${c.stationLabel}"`;
  if (lang === "en") return c.sameCarton ? "This pair is already in this box." : `This pair is already in ${where}.`;
  if (c.sameCarton) return "Cette paire est déjà dans ce carton.";
  return c.kind === "LINE_UNIT" ? `Cette unité est déjà dans ${where}.` : `Cette paire est déjà dans ${where}.`;
}
