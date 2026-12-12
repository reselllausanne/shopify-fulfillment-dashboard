import { prisma } from "@/app/lib/prisma";
import { computeShipmentCoverageForOrders, loadDelrShipmentIdsForOrders, loadShipmentItemsForOrders } from "@/galaxus/warehouse/shipmentLineCoverage";

/**
 * Galaxus sends us nothing back (only ORDP inbound): the supplier portal's exports of open positions
 * ("Item management" → not sent positions / not delivered positions) are the only way to know what Galaxus still
 * expects. This compares them with our copy of the orders, line by line. Read-only: nothing is written anywhere.
 * Used by the daily comparison (admin dashboard, « Galaxus ») and by scripts/galaxus-reconcile-positions.ts, which
 * alone can write the cancellations in our base (--live).
 */

export type Position = {
  providerKey: string;
  gtin: string;
  productId: string;
  manufacturerKey: string;
  qty: number;
  order: string;
  orderDate: string;
  initialDelivery: string;
  currentDelivery: string;
  dispatchDate: string;
  deliveryType: string;
  state: string;
};

export const SHIPPED_STX = /SHIPPED|DELIVERED|IN_TRANSIT|OUT_FOR_DELIVERY|COMPLETED/i;

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

export function readPositions(text: string, name: string): Position[] {
  return positionsFromRows(parseCsv(text.replace(/^\uFEFF/, "")), name);
}

/** The positions of a portal export already split in rows (CSV or the portal's Excel download). */
export function positionsFromRows(rows: string[][], name: string): Position[] {
  if (rows.length === 0) throw new Error(`${name} est vide.`);
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const label = name;
  const col = (col: string) => {
    const at = header.indexOf(col.toLowerCase());
    if (at < 0) throw new Error(`Colonne absente dans ${label} : ${col}`);
    return at;
  };
  const c = {
    providerKey: col("Provider product key"),
    gtin: col("Gtin"),
    productId: col("Product"),
    manufacturerKey: col("Manufacturer key"),
    qty: col("Quantity"),
    order: col("Order"),
    orderDate: col("Order date"),
    initialDelivery: col("Initial delivery date"),
    currentDelivery: col("Current delivery date"),
    dispatchDate: col("Dispatch notification date"),
    deliveryType: col("Delivery type"),
    state: col("Delivery state"),
  };
  return rows.slice(1).map((r) => ({
    providerKey: r[c.providerKey]?.trim() ?? "",
    gtin: bare(r[c.gtin]),
    productId: r[c.productId]?.trim() ?? "",
    manufacturerKey: r[c.manufacturerKey]?.trim() ?? "",
    qty: Number(r[c.qty] ?? 0) || 0,
    order: r[c.order]?.trim() ?? "",
    orderDate: r[c.orderDate]?.trim() ?? "",
    initialDelivery: r[c.initialDelivery]?.trim() ?? "",
    currentDelivery: r[c.currentDelivery]?.trim() ?? "",
    dispatchDate: r[c.dispatchDate]?.trim() ?? "",
    deliveryType: r[c.deliveryType]?.trim() ?? "",
    state: r[c.state]?.trim() ?? "",
  }));
}

export const bare = (g: unknown) => String(g ?? "").replace(/\D/g, "").replace(/^0+/, "");
const key = (order: string, gtin: string) => `${order}|${gtin}`;
export const day = (d: Date | null | undefined) => (d ? new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Zurich" }) : "");

export type LineVerdict =
  | "OK"
  | "WE_SHIPPED_GALAXUS_NOT_SENT"
  | "GALAXUS_SENT_WE_OPEN"
  | "PARTIAL_CLOSED"
  | "GALAXUS_MORE"
  | "CLOSED_DELIVERED"
  | "CLOSED_NEVER_SHIPPED";

export type LineRow = {
  galaxusOrderId: string;
  orderNumber: string | null;
  orderDbId: string;
  orderDate: string;
  galaxusOrderDate: string;
  deliveryType: string | null;
  lineId: string;
  productName: string;
  gtin: string;
  ordered: number;
  shipped: number;
  reserved: number;
  galaxusOpen: number;
  galaxusNotSent: number;
  galaxusCurrentDelivery: string;
  verdict: LineVerdict;
  purchase: string | null;
  purchaseStatus: string | null;
  purchaseAwb: string | null;
  purchaseSeenAt: string;
  stockxShippedNoDelr: boolean;
};

/**
 * Pure: how one of our lines compares with Galaxus. Galaxus lists a position until its pairs are received in its
 * warehouse (or at the customer), and as « not sent » until our shipping notice: what it still waits for from us is
 * its « not sent » quantity, which must equal what we have not shipped. Pairs sent and not yet received are normal.
 */
export function lineVerdict(x: { listed: boolean; ordered: number; shipped: number; galaxusOpen: number; galaxusNotSent: number }): LineVerdict {
  const remaining = Math.max(0, x.ordered - x.shipped);
  if (!x.listed) return x.shipped >= x.ordered ? "CLOSED_DELIVERED" : "CLOSED_NEVER_SHIPPED";
  if (x.galaxusOpen > x.ordered) return "GALAXUS_MORE";
  if (x.galaxusNotSent === remaining) return "OK";
  if (x.galaxusNotSent > remaining) return "WE_SHIPPED_GALAXUS_NOT_SENT";
  if (x.galaxusOpen - x.galaxusNotSent > x.shipped) return "GALAXUS_SENT_WE_OPEN";
  return "PARTIAL_CLOSED";
}

export type ReconcileOrder = { galaxusOrderId: string; orderDbId: string; lines: LineRow[] };

export type Reconcile = {
  at: string;
  notSent: number;
  notDelivered: number;
  csvOrders: number;
  openOrders: number;
  notSentMissing: number;
  rows: LineRow[];
  unknownOrders: Position[];
  galaxusOpenWeClosed: Array<{ order: string; gtin: string; qty: number; dispatchDate: string; ours: string }>;
  unknownLines: Position[];
  orderDateMismatch: Array<{ order: string; ours: string; galaxus: string }>;
  toCancel: ReconcileOrder[];
  toArchive: ReconcileOrder[];
  mixed: Array<{ galaxusOrderId: string; lines: LineRow[] }>;
  stockxNoDelr: LineRow[];
};

export const VERDICT_LABEL: Record<LineVerdict, string> = {
  OK: "Cohérent",
  CLOSED_NEVER_SHIPPED: "Fermée chez Galaxus, jamais expédiée par nous (annulée côté Galaxus)",
  CLOSED_DELIVERED: "Fermée chez Galaxus, expédiée par nous (livrée)",
  PARTIAL_CLOSED: "Galaxus attend moins de paires que nous n'en avons à envoyer (annulation partielle)",
  GALAXUS_MORE: "Galaxus a plus de paires que notre ligne",
  WE_SHIPPED_GALAXUS_NOT_SENT: "Expédiée chez nous, « not sent » chez Galaxus (DELR non reçu ?)",
  GALAXUS_SENT_WE_OPEN: "Avis d'expédition chez Galaxus, rien chez nous",
};

/** Compares the two portal exports with our base. Reads only. */
export async function reconcilePortal(notSent: Position[], notDelivered: Position[], now: Date = new Date()): Promise<Reconcile> {
  const open = new Map<string, Position[]>();
  for (const p of notDelivered) open.set(key(p.order, p.gtin), [...(open.get(key(p.order, p.gtin)) ?? []), p]);
  const unsent = new Map<string, number>();
  for (const p of notSent) unsent.set(key(p.order, p.gtin), (unsent.get(key(p.order, p.gtin)) ?? 0) + p.qty);
  const csvOrders = new Set([...notSent, ...notDelivered].map((p) => p.order));

  // Sanity: every "not sent" position should be in "not delivered" too.
  const notSentMissing = notSent.filter((p) => !open.has(key(p.order, p.gtin)));

  const orders = await prisma.galaxusOrder.findMany({
    where: { OR: [{ cancelledAt: null, archivedAt: null }, { galaxusOrderId: { in: [...csvOrders] } }] },
    select: {
      id: true,
      galaxusOrderId: true,
      orderNumber: true,
      orderDate: true,
      deliveryType: true,
      cancelledAt: true,
      archivedAt: true,
      cancelReason: true,
      lines: {
        select: {
          id: true,
          lineNumber: true,
          productName: true,
          gtin: true,
          buyerPid: true,
          supplierPid: true,
          quantity: true,
          warehouseMarkedShippedAt: true,
          closedAt: true,
          stockxMatches: { select: { unitIndex: true, stockxOrderNumber: true, stockxStatus: true, stockxAwb: true, updatedAt: true } },
          externalBuys: { where: { cancelledAt: null }, select: { unitIndex: true, supplierOrderNumber: true, trackingNumber: true } },
        },
      },
    },
  });
  const ids = orders.map((o) => o.id);
  const refs = orders.map((o) => o.galaxusOrderId);
  const [delr, items, purchases] = await Promise.all([
    loadDelrShipmentIdsForOrders(ids, refs),
    loadShipmentItemsForOrders(ids),
    prisma.stxPurchaseUnit.findMany({
      where: { galaxusOrderId: { in: refs }, cancelledAt: null, stockxOrderNumber: { not: null } },
      select: { galaxusOrderId: true, gtin: true, stockxOrderNumber: true, awb: true, createdAt: true, updatedAt: true },
    }),
  ]);
  const coverage = computeShipmentCoverageForOrders(orders as any, items, delr);
  const byRef = new Map(orders.map((o) => [o.galaxusOrderId, o]));

  const rows: LineRow[] = [];
  const galaxusOpenWeClosed: Array<{ order: string; gtin: string; qty: number; dispatchDate: string; ours: string }> = [];
  const unknownOrders: Position[] = [];
  const unknownLines: Position[] = [];
  const orderDateMismatch: Array<{ order: string; ours: string; galaxus: string }> = [];

  for (const o of orders) {
    const spare = purchases.filter((p) => p.galaxusOrderId === o.galaxusOrderId);
    const known = new Set(o.lines.flatMap((l) => l.stockxMatches.map((m) => m.stockxOrderNumber)));
    if (o.cancelledAt || o.archivedAt) continue; // handled from the CSV side below
    for (const l of o.lines) {
      if (l.closedAt) continue; // already recorded as closed on the Galaxus side
      const g = bare(l.gtin);
      const k = key(o.galaxusOrderId, g);
      const c = coverage[l.id] ?? { ordered: Number(l.quantity ?? 0), shipped: 0, reserved: 0, remaining: Number(l.quantity ?? 0) };
      const ordered = Number(l.quantity ?? 0);
      const shipped = Math.min(ordered, Math.max(0, c.shipped)) || (l.warehouseMarkedShippedAt ? ordered : 0);
      const reserved = Math.min(ordered - shipped, Math.max(0, c.reserved));
      const galaxusRows = open.get(k) ?? [];
      const galaxusOpen = galaxusRows.reduce((a, p) => a + p.qty, 0);
      const galaxusNotSent = unsent.get(k) ?? 0;
      const m = l.stockxMatches[0] ?? null;
      const sp = !m ? spare.find((p) => bare(p.gtin) === g && !known.has(String(p.stockxOrderNumber))) ?? null : null;
      const eb = l.externalBuys[0] ?? null;
      const purchase = m?.stockxOrderNumber ?? sp?.stockxOrderNumber ?? (eb ? `ext:${eb.supplierOrderNumber}` : null);
      const purchaseStatus = m?.stockxStatus ?? (sp ? "purchase unit" : eb ? "external" : null);
      const purchaseAwb = m?.stockxAwb ?? sp?.awb ?? eb?.trackingNumber ?? null;
      const purchaseSeenAt = day(m?.updatedAt ?? sp?.updatedAt ?? null);
      const verdict = lineVerdict({ listed: galaxusRows.length > 0, ordered, shipped, galaxusOpen, galaxusNotSent });
      const direct = o.deliveryType !== "warehouse_delivery";
      const stockxShippedNoDelr = direct && galaxusNotSent > 0 && shipped === 0 && Boolean(purchaseAwb) && SHIPPED_STX.test(String(purchaseStatus ?? ""));
      if (galaxusRows[0] && day(o.orderDate) !== galaxusRows[0].orderDate) orderDateMismatch.push({ order: o.galaxusOrderId, ours: day(o.orderDate), galaxus: galaxusRows[0].orderDate });
      rows.push({
        galaxusOrderId: o.galaxusOrderId,
        orderNumber: o.orderNumber,
        orderDbId: o.id,
        orderDate: day(o.orderDate),
        galaxusOrderDate: galaxusRows[0]?.orderDate ?? "",
        deliveryType: o.deliveryType,
        lineId: l.id,
        productName: l.productName,
        gtin: g,
        ordered,
        shipped,
        reserved,
        galaxusOpen,
        galaxusNotSent,
        galaxusCurrentDelivery: galaxusRows[0]?.currentDelivery ?? "",
        verdict,
        purchase,
        purchaseStatus,
        purchaseAwb,
        purchaseSeenAt,
        stockxShippedNoDelr,
      });
    }
  }

  const seen = new Set(rows.map((r) => key(r.galaxusOrderId, r.gtin)));
  for (const p of notDelivered) {
    const o = byRef.get(p.order);
    if (!o) {
      unknownOrders.push(p);
      continue;
    }
    if (o.cancelledAt || o.archivedAt) {
      galaxusOpenWeClosed.push({ order: p.order, gtin: p.gtin, qty: p.qty, dispatchDate: p.dispatchDate, ours: o.cancelledAt ? `annulée chez nous le ${day(o.cancelledAt)} (${o.cancelReason ?? "sans motif"})` : `archivée chez nous le ${day(o.archivedAt)}` });
      continue;
    }
    if (!seen.has(key(p.order, p.gtin))) unknownLines.push(p);
  }

  // Order-level decisions.
  const byOrder = new Map<string, LineRow[]>();
  for (const r of rows) byOrder.set(r.galaxusOrderId, [...(byOrder.get(r.galaxusOrderId) ?? []), r]);
  const toCancel: Array<{ galaxusOrderId: string; orderDbId: string; lines: LineRow[] }> = [];
  const toArchive: Array<{ galaxusOrderId: string; orderDbId: string; lines: LineRow[] }> = [];
  const mixed: Array<{ galaxusOrderId: string; lines: LineRow[] }> = [];
  for (const [ref, ls] of byOrder) {
    const closed = ls.every((r) => r.verdict === "CLOSED_DELIVERED" || r.verdict === "CLOSED_NEVER_SHIPPED");
    if (closed && ls.every((r) => r.verdict === "CLOSED_NEVER_SHIPPED" && r.shipped === 0)) toCancel.push({ galaxusOrderId: ref, orderDbId: ls[0].orderDbId, lines: ls });
    else if (closed && ls.every((r) => r.verdict === "CLOSED_DELIVERED")) toArchive.push({ galaxusOrderId: ref, orderDbId: ls[0].orderDbId, lines: ls });
    else if (ls.some((r) => r.verdict === "CLOSED_DELIVERED" || r.verdict === "CLOSED_NEVER_SHIPPED" || r.verdict === "PARTIAL_CLOSED")) mixed.push({ galaxusOrderId: ref, lines: ls });
  }

  const stockxNoDelr = rows.filter((r) => r.stockxShippedNoDelr);

  return {
    at: now.toISOString(),
    notSent: notSent.length,
    notDelivered: notDelivered.length,
    csvOrders: csvOrders.size,
    openOrders: orders.filter((o) => !o.cancelledAt && !o.archivedAt).length,
    notSentMissing: notSentMissing.length,
    rows,
    unknownOrders,
    galaxusOpenWeClosed,
    unknownLines,
    orderDateMismatch,
    toCancel,
    toArchive,
    mixed,
    stockxNoDelr,
  };
}

/** The report in Markdown, the same one the script has always written. */
export function reconcileMarkdown(r: Reconcile): string {
  const { rows, unknownOrders, galaxusOpenWeClosed, unknownLines, orderDateMismatch, toCancel, toArchive, mixed, stockxNoDelr } = r;
  const count = (v: LineVerdict) => rows.filter((x) => x.verdict === v).length;
  const units = (rs: LineRow[]) => rs.reduce((a, x) => a + Math.max(0, x.ordered - x.shipped), 0);
  const withPurchase = (rs: LineRow[]) => rs.filter((x) => x.purchase);
  const cancelLines = toCancel.flatMap((o) => o.lines);
  const md: string[] = [];
  md.push(`# Galaxus — positions ouvertes (export portail) contre notre base`);
  md.push("");
  md.push(`Export : ${r.notSent} positions « not sent », ${r.notDelivered} positions « not delivered » (${r.csvOrders} commandes). Chez nous : ${r.openOrders} commandes ouvertes, ${rows.length} lignes.`);
  if (r.notSentMissing) md.push(`Attention : ${r.notSentMissing} positions « not sent » n'apparaissent pas dans « not delivered ».`);
  md.push("");
  md.push(`| Verdict ligne | Lignes | Unités restantes | Dont avec achat |`);
  md.push(`|---|---:|---:|---:|`);
  const label = VERDICT_LABEL;

  for (const v of Object.keys(label) as LineVerdict[]) {
    const rs = rows.filter((r) => r.verdict === v);
    md.push(`| ${label[v]} | ${rs.length} | ${units(rs)} | ${withPurchase(rs).length} |`);
  }
  md.push("");
  md.push(`Côté export : ${unknownOrders.length} positions de commandes inconnues chez nous, ${galaxusOpenWeClosed.length} positions encore ouvertes chez Galaxus mais annulées/archivées chez nous, ${unknownLines.length} positions sans ligne correspondante (GTIN) chez nous.`);
  md.push(`Dates de commande différentes (jour, Europe/Zurich) : ${orderDateMismatch.length}.`);
  md.push("");
  md.push(`## Décisions par commande`);
  md.push(`- À annuler chez nous (toutes les lignes fermées chez Galaxus, rien expédié) : **${toCancel.length} commandes, ${cancelLines.length} lignes, ${units(cancelLines)} unités**, dont ${withPurchase(cancelLines).length} lignes avec un achat (paire achetée pour une commande annulée).`);
  md.push(`- À archiver (toutes les lignes fermées chez Galaxus, tout expédié) : ${toArchive.length} commandes.`);
  md.push(`- Mixtes (une partie fermée chez Galaxus, le reste ouvert) : ${mixed.length} commandes — rien à faire sans annulation par ligne.`);
  md.push(`- Livraison directe expédiée par StockX (numéro de colis connu) mais jamais annoncée à Galaxus (pas de DELR) : **${stockxNoDelr.length} lignes**.`);
  md.push("");
  const table = (rs: LineRow[]) => {
    md.push(`| Commande | N° client | Date | Type | Produit | GTIN | Qté | Exp. | Galaxus ouvert | Achat | Statut achat | Colis | Vu le |`);
    md.push(`|---|---|---|---|---|---|---:|---:|---:|---|---|---|---|`);
    for (const r of rs) md.push(`| ${r.galaxusOrderId} | ${r.orderNumber ?? ""} | ${r.orderDate} | ${r.deliveryType === "warehouse_delivery" ? "WH" : "DD"} | ${r.productName.replace(/\|/g, "/")} | ${r.gtin} | ${r.ordered} | ${r.shipped} | ${r.galaxusOpen} | ${r.purchase ?? ""} | ${r.purchaseStatus ?? ""} | ${r.purchaseAwb ?? ""} | ${r.purchaseSeenAt} |`);
    md.push("");
  };
  md.push(`## Fermées chez Galaxus, jamais expédiées (${count("CLOSED_NEVER_SHIPPED")})`);
  table(rows.filter((r) => r.verdict === "CLOSED_NEVER_SHIPPED"));
  md.push(`## StockX a expédié, Galaxus n'a pas reçu notre avis d'expédition (${stockxNoDelr.length})`);
  table(stockxNoDelr);
  md.push(`## Expédiée chez nous, « not sent » chez Galaxus (${count("WE_SHIPPED_GALAXUS_NOT_SENT")})`);
  table(rows.filter((r) => r.verdict === "WE_SHIPPED_GALAXUS_NOT_SENT"));
  md.push(`## Avis d'expédition chez Galaxus, rien chez nous (${count("GALAXUS_SENT_WE_OPEN")})`);
  table(rows.filter((r) => r.verdict === "GALAXUS_SENT_WE_OPEN"));
  md.push(`## Annulation partielle (${count("PARTIAL_CLOSED")}) et Galaxus en attend plus (${count("GALAXUS_MORE")})`);
  table(rows.filter((r) => r.verdict === "PARTIAL_CLOSED" || r.verdict === "GALAXUS_MORE"));
  md.push(`## Commandes mixtes (${mixed.length})`);
  table(mixed.flatMap((m) => m.lines));
  md.push(`## Positions Galaxus de commandes inconnues chez nous (${unknownOrders.length})`);
  md.push(`| Commande | Date | Type | Clé | GTIN | Qté | Livraison prévue | Avis d'expédition |`);
  md.push(`|---|---|---|---|---|---:|---|---|`);
  for (const p of unknownOrders) md.push(`| ${p.order} | ${p.orderDate} | ${p.deliveryType} | ${p.providerKey} | ${p.gtin} | ${p.qty} | ${p.currentDelivery} | ${p.dispatchDate} |`);
  md.push("");
  md.push(`## Ouvertes chez Galaxus, annulées ou archivées chez nous (${galaxusOpenWeClosed.length})`);
  md.push(`| Commande | GTIN | Qté | Avis d'expédition | Chez nous |`);
  md.push(`|---|---|---:|---|---|`);
  for (const p of galaxusOpenWeClosed) md.push(`| ${p.order} | ${p.gtin} | ${p.qty} | ${p.dispatchDate} | ${p.ours} |`);
  md.push("");
  md.push(`## Positions sans ligne correspondante chez nous (${unknownLines.length})`);
  md.push(`| Commande | Clé | GTIN | Qté |`);
  md.push(`|---|---|---|---:|`);
  for (const p of unknownLines) md.push(`| ${p.order} | ${p.providerKey} | ${p.gtin} | ${p.qty} |`);
  md.push("");
  md.push(`## Dates de commande différentes (${orderDateMismatch.length})`);
  for (const d of orderDateMismatch.slice(0, 50)) md.push(`- ${d.order} : chez nous ${d.ours}, Galaxus ${d.galaxus}`);
  md.push("");

  return md.join("\n");
}

export type Closures = { lines: number; orders: number; at: string; reason: string };

/** Pure: the lines Galaxus no longer expects that we never fully shipped, and the orders left with nothing of them. */
export function closuresOf(r: Reconcile): { lineIds: string[]; orderIds: string[] } {
  const cancelled = new Set(r.toCancel.map((o) => o.orderDbId));
  return {
    lineIds: r.rows.filter((x) => x.verdict === "CLOSED_NEVER_SHIPPED").map((x) => x.lineId),
    orderIds: [...cancelled],
  };
}

/**
 * Writes, in our base only (nothing goes to Galaxus), what the portal says is over: each line Galaxus no longer
 * lists and that we did not ship in full is closed (its unshipped pairs leave the order book, the buyer skips it);
 * an order with every line closed and nothing shipped is cancelled. Pairs already shipped stay confirmed.
 */
export async function applyPortalClosures(r: Reconcile, now: Date = new Date()): Promise<Closures> {
  const { lineIds, orderIds } = closuresOf(r);
  const reason = `Fermée côté Galaxus : absente des positions ouvertes du portail (liste du ${day(now)}).`;
  const chunks = <T>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
  let lines = 0;
  for (const ids of chunks(lineIds)) lines += (await prisma.galaxusOrderLine.updateMany({ where: { id: { in: ids }, closedAt: null }, data: { closedAt: now, closedReason: reason } })).count;
  let orders = 0;
  for (const ids of chunks(orderIds)) orders += (await prisma.galaxusOrder.updateMany({ where: { id: { in: ids }, cancelledAt: null, archivedAt: null }, data: { cancelledAt: now, cancelReason: reason } })).count;
  return { lines, orders, at: now.toISOString(), reason };
}
