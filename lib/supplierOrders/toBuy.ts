import type { PrismaClient } from "@prisma/client";
import { productKey } from "@/lib/orderbook/allocation";
import { bookTablesExist, listOpenUnits } from "@/lib/orderbook/book";
import { loadShelf } from "@/lib/orderbook/shelf";
import { describeUnits, isOurSupply } from "@/lib/orderbook/todo";
import { CHANNEL_LABEL, type Channel } from "@/lib/orderbook/types";
import type { PoStatus } from "./types";

/**
 * The customer pairs nobody has bought yet, as the Commandes page counts them (« À acheter » and « Achat annulé »:
 * nothing bought, no pair on the shelves for them), grouped by model and size, each with the supplier order it is
 * already on, if any. What « Créer depuis les commandes à acheter » offers. Read-only.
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
  issue: "TO_BUY" | "SUPPLIER_CANCELLED";
  issueText: string;
  /** Already on this supplier order (a draft, usually): not offered again. */
  onOrder: { id: string; reference: string; status: PoStatus } | null;
};

export type ToBuyGroup = {
  key: string;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  imageUrl: string | null;
  express: boolean;
  oldestOrderedAt: string;
  units: ToBuyUnit[];
};

export type ToBuyResult = { available: boolean; groups: ToBuyGroup[]; count: number; free: number; warnings: string[] };

const DAY = 86_400_000;

export async function listToBuy(db: PrismaClient, now: Date = new Date()): Promise<ToBuyResult> {
  if (!(await bookTablesExist(db).catch(() => false))) return { available: false, groups: [], count: 0, free: 0, warnings: ["Carnet de commandes non installé sur cette base."] };
  const warnings: string[] = [];
  const open = await listOpenUnits(db);
  const shelf = await loadShelf(db, open.filter(isOurSupply)).catch(() => null);
  if (!shelf) warnings.push("Stock de l'entrepôt non lu : les paires en rayon ne sont pas déduites.");
  const { rows } = describeUnits(open, shelf, now);
  const wanted = rows.filter((r) => r.issue.kind === "TO_BUY" || r.issue.kind === "SUPPLIER_CANCELLED");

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
      g = { key, productName: u.productName, sizeLabel: u.sizeLabel, gtin: u.gtin, imageUrl: u.imageUrl, express: false, oldestOrderedAt: u.orderedAt.toISOString(), units: [] };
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
      issue: issue.kind as ToBuyUnit["issue"],
      issueText: issue.text,
      onOrder: onOrder.get(u.id) ?? null,
    });
  }
  const list = [...groups.values()];
  for (const g of list) g.units.sort((a, b) => Number(b.express) - Number(a.express) || a.orderedAt.localeCompare(b.orderedAt));
  list.sort((a, b) => Number(b.express) - Number(a.express) || a.oldestOrderedAt.localeCompare(b.oldestOrderedAt));
  return { available: true, groups: list, count: wanted.length, free: wanted.filter((r) => !onOrder.has(r.unit.id)).length, warnings };
}
