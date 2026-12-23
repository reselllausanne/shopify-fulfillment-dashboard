import type { PrismaClient } from "@prisma/client";
import { productKey } from "@/lib/orderbook/allocation";
import { bookTablesExist, listOpenUnits } from "@/lib/orderbook/book";
import { loadShelf } from "@/lib/orderbook/shelf";
import { describeUnits, isOurSupply } from "@/lib/orderbook/todo";
import { CHANNEL_LABEL, type Channel } from "@/lib/orderbook/types";
import { styleCodes } from "./orders";
import type { PoStatus } from "./types";
import { splitSizeFromName } from "./sizeInName";
import { linksToOrder, stateText } from "./unitWords";

/**
 * Every open customer pair (Théo 23.12: the supplier page shows all orders), grouped by model and size, each with
 * the supplier order it is already on, if any. What « Créer depuis les commandes » offers. Read-only.
 *
 * `toBuy` marks the pairs nobody has bought yet, as the Commandes page counts them (« À acheter » and « Achat
 * annulé »: nothing bought, no pair on the shelves for them): those are linked to their customer order. The others
 * (already bought, on their way, on the shelves) are shown with their state; picked, they go on the supplier order
 * as restock, never linked, so the purchase the customer order already has stays as it is.
 */

export type ToBuyUnit = {
  id: string;
  channel: string;
  channelLabel: string;
  orderRef: string;
  customerName: string | null;
  express: boolean;
  orderedAt: string;
  ageDays: number;
  issue: "TO_BUY" | "SUPPLIER_CANCELLED" | null;
  issueText: string;
  /** Nobody bought it yet. */
  toBuy: boolean;
  /** Picked, the supplier line is linked to this customer order (commandée or en stock); else it goes on as restock. */
  links: boolean;
  state: string;
  /** « Achetée · STOCKX 03-… », « En route vers nous », … What a person reads next to an order already supplied. */
  stateText: string;
  /** Already on this supplier order (a draft, usually): not offered again. */
  onOrder: { id: string; reference: string; status: PoStatus } | null;
};

export type ToBuyGroup = {
  key: string;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  /** Manufacturer style code (KickDB), e.g. 1016223-CHE: what the search finds besides the name. */
  styleCode: string | null;
  imageUrl: string | null;
  express: boolean;
  oldestOrderedAt: string;
  units: ToBuyUnit[];
};

export type ToBuyResult = {
  available: boolean;
  groups: ToBuyGroup[];
  /** Pairs nobody bought yet. */
  count: number;
  /** Of those, not on a supplier order yet. */
  free: number;
  /** Every open pair shown. */
  total: number;
  warnings: string[];
};

const DAY = 86_400_000;

export async function listToBuy(db: PrismaClient, now: Date = new Date()): Promise<ToBuyResult> {
  if (!(await bookTablesExist(db).catch(() => false))) return { available: false, groups: [], count: 0, free: 0, total: 0, warnings: ["Carnet de commandes non installé sur cette base."] };
  const warnings: string[] = [];
  const open = await listOpenUnits(db);
  const shelf = await loadShelf(db, open.filter(isOurSupply)).catch(() => null);
  if (!shelf) warnings.push("Stock de l'entrepôt non lu : les paires en rayon ne sont pas déduites.");
  const { rows } = describeUnits(open, shelf, now);
  const issueBy = new Map(rows.filter((r) => r.issue.kind === "TO_BUY" || r.issue.kind === "SUPPLIER_CANCELLED").map((r) => [r.unit.id, r.issue]));
  const wanted = open.filter(isOurSupply).map((unit) => ({ unit, issue: issueBy.get(unit.id) ?? null }));

  const ids = wanted.map((r) => r.unit.id);
  const busy = ids.length
    ? await db.supplierPurchaseOrderLine.findMany({
        where: { orderBookUnitId: { in: ids }, status: { in: ["OPEN", "RECEIVED"] } },
        select: { orderBookUnitId: true, order: { select: { id: true, reference: true, status: true } } },
      })
    : [];
  const onOrder = new Map(busy.map((b) => [b.orderBookUnitId as string, { id: b.order.id, reference: b.order.reference, status: b.order.status as PoStatus }]));

  const groups = new Map<string, ToBuyGroup>();
  for (const { unit: u, issue } of wanted) {
    const key = productKey(u);
    let g = groups.get(key);
    if (!g) {
      g = { key, ...splitSizeFromName(u.productName, u.sizeLabel), gtin: u.gtin, styleCode: null, imageUrl: u.imageUrl, express: false, oldestOrderedAt: u.orderedAt.toISOString(), units: [] };
      groups.set(key, g);
    }
    if (!g.imageUrl && u.imageUrl) g.imageUrl = u.imageUrl;
    if (u.express) g.express = true;
    if (u.orderedAt.toISOString() < g.oldestOrderedAt) g.oldestOrderedAt = u.orderedAt.toISOString();
    g.units.push({
      id: u.id,
      channel: u.channel,
      channelLabel: CHANNEL_LABEL[u.channel as Channel] ?? u.channel,
      orderRef: u.orderRef,
      customerName: u.customerName,
      express: u.express,
      orderedAt: u.orderedAt.toISOString(),
      ageDays: Math.max(0, Math.floor((now.getTime() - u.orderedAt.getTime()) / DAY)),
      issue: (issue?.kind ?? null) as ToBuyUnit["issue"],
      issueText: issue?.text ?? "",
      toBuy: Boolean(issue),
      links: linksToOrder(u.state),
      state: u.state,
      stateText: !issue && u.state === "ORDERED" ? "Une paire en rayon la sert" : stateText(u),
      onOrder: onOrder.get(u.id) ?? null,
    });
  }
  const list = [...groups.values()];
  const styles = await styleCodes(db, list.map((g) => g.gtin)).catch(() => new Map<string, string>());
  const keyOf = (gtin: string | null) => String(gtin ?? "").replace(/\s+/g, "").replace(/^0+/, "");
  for (const g of list) g.styleCode = styles.get(keyOf(g.gtin)) ?? null;
  // KickDB does not know every model: the supplier catalogue's own reference (StockX style code) fills the gaps.
  const missing = list.filter((g) => !g.styleCode && g.gtin).map((g) => String(g.gtin).replace(/\s+/g, ""));
  if (missing.length) {
    const rows = await db.supplierVariant
      .findMany({ where: { gtin: { in: missing } }, select: { gtin: true, supplierSku: true }, take: 5000 })
      .catch(() => []);
    const bySku = new Map<string, string>();
    for (const r of rows) {
      const sku = String(r.supplierSku ?? "").trim();
      if (r.gtin && sku && !/^(STX|NER|GLX|WHS|THE)_/i.test(sku) && !bySku.has(keyOf(r.gtin))) bySku.set(keyOf(r.gtin), sku.slice(0, 60));
    }
    for (const g of list) if (!g.styleCode) g.styleCode = bySku.get(keyOf(g.gtin)) ?? null;
  }
  const buy = (g: ToBuyGroup) => g.units.some((u) => u.toBuy);
  for (const g of list) g.units.sort((a, b) => Number(b.toBuy) - Number(a.toBuy) || Number(b.express) - Number(a.express) || a.orderedAt.localeCompare(b.orderedAt));
  // Something to buy first, then the most recent orders: yesterday's sale is near the top, not under a month of others.
  list.sort((a, b) => Number(buy(b)) - Number(buy(a)) || Number(b.express) - Number(a.express) || (buy(a) ? a.oldestOrderedAt.localeCompare(b.oldestOrderedAt) : newest(b).localeCompare(newest(a))));
  const toBuy = wanted.filter((r) => r.issue);
  return { available: true, groups: list, count: toBuy.length, free: toBuy.filter((r) => !onOrder.has(r.unit.id)).length, total: wanted.length, warnings };
}

const newest = (g: ToBuyGroup) => g.units.reduce((m, u) => (u.orderedAt > m ? u.orderedAt : m), g.oldestOrderedAt);
