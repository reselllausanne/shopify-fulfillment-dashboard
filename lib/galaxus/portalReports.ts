import fs from "node:fs/promises";
import path from "node:path";
import { applyPortalClosures, closuresOf, day, reconcileMarkdown, reconcilePortal, VERDICT_LABEL, type Closures, type LineRow, type LineVerdict, type Position, type Reconcile } from "./portalReconcile";

/**
 * The daily comparison with the Galaxus supplier portal. Each day the two lists of open positions (not sent,
 * not delivered) are downloaded (portalDownload.ts), kept as they came, compared with our base (read-only) and the
 * result kept beside them. The dashboard shows the last one among the problems.
 *
 *   .data/galaxus-portal/YYYY-MM-DD/not-sent.xlsx, not-delivered.xlsx, report.json, report.md
 *   .data/galaxus-portal/latest.json   the summary of the newest comparison
 */

const DIR = path.join(process.cwd(), ".data", "galaxus-portal");

/** One line that differs, in the words of the dashboard. */
export type PortalDiff = {
  order: string;
  orderNumber: string | null;
  direct: boolean | null;
  product: string | null;
  gtin: string;
  qty: number;
  shipped: number | null;
  galaxusOpen: number | null;
  purchase: string | null;
  purchaseStatus: string | null;
  awb: string | null;
  note: string | null;
};

export type PortalGroupKey = "UNKNOWN_ORDER" | "OPEN_THERE_CLOSED_HERE" | "CLOSED_NEVER_SHIPPED" | "STOCKX_SHIPPED_NO_DELR" | "WE_SHIPPED_GALAXUS_NOT_SENT" | "GALAXUS_SENT_WE_OPEN" | "QTY" | "UNKNOWN_LINE";

export type PortalGroup = { key: PortalGroupKey; title: string; hint: string; tone: "red" | "amber"; diffs: PortalDiff[] };

export type PortalSummary = {
  at: string;
  /** The day (Europe/Zurich) the exports are from. */
  day: string;
  source: "upload" | "download";
  by: string | null;
  exportPositions: { notSent: number; notDelivered: number; orders: number };
  ours: { openOrders: number; lines: number };
  ok: number;
  /** Lines that differ, all groups together: 0 when we are up to date. */
  differences: number;
  groups: PortalGroup[];
  /** Orders whose every line Galaxus closed and we never shipped: to cancel on our side (the script with --live does it). */
  toCancel: number;
  toArchive: number;
  /** What this run closed in our base (positions Galaxus no longer expects), null when nothing was closed. */
  closed?: Closures | null;
  /** Why the closing was left to a person this time (too many at once: the list may be incomplete). */
  closeSkipped?: string | null;
};

/** At most this share of our open lines is closed in one run: more looks like an incomplete list. */
const MAX_CLOSE_SHARE = 0.1;
const MAX_CLOSE_FLOOR = 20;

/** Pure: may a run close these lines by itself. */
export function closeAllowed(r: Pick<Reconcile, "rows" | "notDelivered">, toClose: number): string | null {
  if (toClose === 0) return null;
  if (r.notDelivered === 0) return "la liste du portail est vide";
  const max = Math.max(MAX_CLOSE_FLOOR, Math.floor(r.rows.length * MAX_CLOSE_SHARE));
  return toClose > max ? `${toClose} positions à fermer d'un coup (au-delà de ${max}) : la liste est peut-être incomplète, à vérifier` : null;
}

const GROUP: Record<PortalGroupKey, { title: string; hint: string; tone: "red" | "amber" }> = {
  UNKNOWN_ORDER: { title: "Commandes Galaxus inconnues chez nous", hint: "Galaxus attend ces positions et nous n'avons jamais reçu la commande (ORDP manqué) : personne ne l'achète.", tone: "red" },
  OPEN_THERE_CLOSED_HERE: { title: "Ouvertes chez Galaxus, annulées ou archivées chez nous", hint: "Galaxus les attend encore : à expédier, ou à annuler sur le portail.", tone: "red" },
  CLOSED_NEVER_SHIPPED: { title: "Annulées chez Galaxus, encore ouvertes chez nous", hint: "Galaxus ne les attend plus : ne pas acheter, fermer la position chez nous.", tone: "red" },
  STOCKX_SHIPPED_NO_DELR: { title: "Parties de StockX, jamais annoncées à Galaxus", hint: "Livraison directe expédiée (numéro de colis connu) sans avis d'expédition (DELR) : Galaxus la croit en retard.", tone: "red" },
  WE_SHIPPED_GALAXUS_NOT_SENT: { title: "Expédiées chez nous, « pas envoyées » chez Galaxus", hint: "Notre avis d'expédition n'est pas arrivé ou pas compté chez Galaxus.", tone: "amber" },
  GALAXUS_SENT_WE_OPEN: { title: "Annoncées chez Galaxus, rien chez nous", hint: "Galaxus a un avis d'expédition que notre base ne connaît pas.", tone: "amber" },
  QTY: { title: "Quantités différentes", hint: "Galaxus en attend moins (annulation partielle) ou plus que notre ligne.", tone: "amber" },
  UNKNOWN_LINE: { title: "Positions sans ligne chez nous", hint: "La commande existe chez nous mais pas cet article (code-barres différent).", tone: "amber" },
};

const fromLine = (r: LineRow, note: string | null = null): PortalDiff => ({
  order: r.galaxusOrderId,
  orderNumber: r.orderNumber,
  direct: r.deliveryType ? r.deliveryType !== "warehouse_delivery" : null,
  product: r.productName,
  gtin: r.gtin,
  qty: r.ordered,
  shipped: r.shipped,
  galaxusOpen: r.galaxusOpen,
  purchase: r.purchase,
  purchaseStatus: r.purchaseStatus,
  awb: r.purchaseAwb,
  note,
});

const fromPosition = (p: Position, note: string | null = null): PortalDiff => ({
  order: p.order,
  orderNumber: null,
  direct: p.deliveryType ? !/warehouse|lager/i.test(p.deliveryType) : null,
  product: null,
  gtin: p.gtin,
  qty: p.qty,
  shipped: null,
  galaxusOpen: p.qty,
  purchase: null,
  purchaseStatus: null,
  awb: null,
  note,
});

/** Pure: the comparison as the dashboard reads it, the empty groups left out. */
export function summarize(r: Reconcile, meta: { source: PortalSummary["source"]; by: string | null; day: string }): PortalSummary {
  const lines = (v: LineVerdict) => r.rows.filter((x) => x.verdict === v);
  const delr = new Set(r.stockxNoDelr.map((x) => x.lineId));
  const groups: Record<PortalGroupKey, PortalDiff[]> = {
    UNKNOWN_ORDER: r.unknownOrders.map((p) => fromPosition(p, p.currentDelivery ? `livraison prévue ${p.currentDelivery}` : null)),
    OPEN_THERE_CLOSED_HERE: r.galaxusOpenWeClosed.map((p) => ({ ...fromPosition({ order: p.order, gtin: p.gtin, qty: p.qty } as Position), note: p.ours })),
    CLOSED_NEVER_SHIPPED: lines("CLOSED_NEVER_SHIPPED").map((x) => fromLine(x, x.purchase ? "une paire a été achetée pour elle" : null)),
    STOCKX_SHIPPED_NO_DELR: r.stockxNoDelr.map((x) => fromLine(x)),
    WE_SHIPPED_GALAXUS_NOT_SENT: lines("WE_SHIPPED_GALAXUS_NOT_SENT").filter((x) => !delr.has(x.lineId)).map((x) => fromLine(x)),
    GALAXUS_SENT_WE_OPEN: lines("GALAXUS_SENT_WE_OPEN").filter((x) => !delr.has(x.lineId)).map((x) => fromLine(x)),
    QTY: [...lines("PARTIAL_CLOSED"), ...lines("GALAXUS_MORE")].map((x) => fromLine(x, VERDICT_LABEL[x.verdict])),
    UNKNOWN_LINE: r.unknownLines.map((p) => fromPosition(p)),
  };
  const shown = (Object.keys(GROUP) as PortalGroupKey[]).filter((k) => groups[k].length > 0).map((k) => ({ key: k, ...GROUP[k], diffs: groups[k] }));
  return {
    at: r.at,
    day: meta.day,
    source: meta.source,
    by: meta.by,
    exportPositions: { notSent: r.notSent, notDelivered: r.notDelivered, orders: r.csvOrders },
    ours: { openOrders: r.openOrders, lines: r.rows.length },
    ok: lines("OK").length,
    differences: shown.reduce((a, g) => a + g.diffs.length, 0),
    groups: shown,
    toCancel: r.toCancel.length,
    toArchive: r.toArchive.length,
  };
}

/** Keeps the two lists of the day as they came, compares them with our base, keeps the report. Writes nothing in the base. */
export async function runPortalComparisonOnPositions(input: { notSent: Position[]; notDelivered: Position[]; files: Record<string, Buffer | string>; source: PortalSummary["source"]; by?: string | null; now?: Date; autoClose?: boolean }): Promise<PortalSummary> {
  const now = input.now ?? new Date();
  let report = await reconcilePortal(input.notSent, input.notDelivered, now);
  let closed: Closures | null = null;
  let closeSkipped: string | null = null;
  if (input.autoClose) {
    const toClose = closuresOf(report).lineIds.length;
    closeSkipped = closeAllowed(report, toClose);
    if (toClose > 0 && !closeSkipped) {
      closed = await applyPortalClosures(report, now);
      // What is left once the closed positions are out.
      report = await reconcilePortal(input.notSent, input.notDelivered, now);
    }
  }
  const today = day(now);
  const summary: PortalSummary = { ...summarize(report, { source: input.source, by: input.by ?? null, day: today }), closed, closeSkipped };
  const dir = path.join(DIR, today);
  await fs.mkdir(dir, { recursive: true });
  await Promise.all([
    ...Object.entries(input.files).map(([name, data]) => fs.writeFile(path.join(dir, name), data)),
    fs.writeFile(path.join(dir, "report.json"), JSON.stringify(report)),
    fs.writeFile(path.join(dir, "report.md"), reconcileMarkdown(report)),
  ]);
  const tmp = path.join(DIR, `latest.json.${process.pid}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(summary));
  await fs.rename(tmp, path.join(DIR, "latest.json"));
  return summary;
}

export async function loadLatestPortalSummary(): Promise<PortalSummary | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(DIR, "latest.json"), "utf8")) as PortalSummary;
  } catch {
    return null;
  }
}
