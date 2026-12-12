import fs from "node:fs/promises";
import path from "node:path";
import { day, readPositions, reconcileMarkdown, reconcilePortal, VERDICT_LABEL, type LineRow, type LineVerdict, type Position, type Reconcile } from "./portalReconcile";

/**
 * The daily comparison with the Galaxus supplier portal. Each day the two exports of open positions (not sent,
 * not delivered) are dropped here, by hand on the admin dashboard or by the downloader, kept as they came, compared
 * with our base (read-only) and the result kept beside them. The dashboard shows the last one.
 *
 *   .data/galaxus-portal/YYYY-MM-DD/not-sent.csv, not-delivered.csv, report.json, report.md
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
};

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

/** Keeps the two exports of the day, compares them with our base, keeps the report. Writes nothing in the base. */
export async function runPortalComparison(input: { notSent: string; notDelivered: string; source: PortalSummary["source"]; by?: string | null; now?: Date }): Promise<PortalSummary> {
  const now = input.now ?? new Date();
  const notSent = readPositions(input.notSent, "l'export « not sent »");
  const notDelivered = readPositions(input.notDelivered, "l'export « not delivered »");
  const report = await reconcilePortal(notSent, notDelivered, now);
  const today = day(now);
  const summary = summarize(report, { source: input.source, by: input.by ?? null, day: today });
  const dir = path.join(DIR, today);
  await fs.mkdir(dir, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(dir, "not-sent.csv"), input.notSent),
    fs.writeFile(path.join(dir, "not-delivered.csv"), input.notDelivered),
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
