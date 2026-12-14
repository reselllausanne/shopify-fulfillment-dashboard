import type { NormalizedGoatOrder } from "@/app/lib/goat/normalize";
import { cancelUnitSupply, setUnitSupply, type BookDb } from "./book";
import { normalizeOrderNumber, wordFor } from "./stockxSync";

/**
 * GOAT purchases typed in « Saisir l'achat » (supplier GOAT + order number): what the GOAT order history says is
 * written in the book, like StockX. Late pairs need nothing more: the book's late rules apply to every supplier.
 */

export type GoatWord = Pick<NormalizedGoatOrder, "orderNumber" | "statusKey" | "statusTitle" | "awb" | "estimatedDeliveryDate" | "latestEstimatedDeliveryDate">;

const key = (n: string | null | undefined) => normalizeOrderNumber(n).replace(/^(GOAT-|#)/, "");
const date = (raw: string | null) => {
  const d = raw ? new Date(raw) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

export async function applyGoatOrders(db: BookDb, orders: GoatWord[], now: Date = new Date()): Promise<{ matched: number; said: string[] }> {
  const byNumber = new Map(orders.map((o) => [key(o.orderNumber), o]));
  const units = await db.orderBookUnit.findMany({ where: { supplierName: { equals: "GOAT", mode: "insensitive" }, supplierRef: { not: null }, state: { in: ["BOUGHT", "IN_TRANSIT"] } } });
  const said: string[] = [];
  let matched = 0;
  for (const u of units) {
    const o = byNumber.get(key(u.supplierRef));
    if (!o) continue;
    matched += 1;
    const word = wordFor(String(o.statusKey ?? "").trim().toUpperCase().replace(/\s+/g, "_"), o.statusTitle);
    const eta = date(o.latestEstimatedDeliveryDate ?? o.estimatedDeliveryDate);
    const label = `${u.orderRef} · ${u.productName}`;
    const note = `Selon l'historique GOAT (${o.statusKey ?? o.statusTitle ?? "sans statut"}).`;
    if (word === "CANCELLED") {
      await cancelUnitSupply(db, { unitId: u.id, actor: null, note: `${note} Annulée : à racheter.` }, now);
      said.push(`${label} : annulée chez GOAT, à racheter.`);
      continue;
    }
    const delivered = word === "DELIVERED";
    const tracking = !u.tracking && o.awb ? o.awb : undefined;
    const shipped = word === "SHIPPED" && u.state !== "IN_TRANSIT";
    if (!delivered && !shipped && !tracking && !(eta && !u.eta)) continue;
    await setUnitSupply(db, { unitId: u.id, source: "GOAT", actor: null, ...(delivered ? { deliveredAt: now } : {}), ...(shipped || tracking ? { shippedAt: now } : {}), ...(tracking ? { tracking } : {}), ...(eta && !u.eta ? { eta } : {}), note }, now);
    said.push(`${label} : ${delivered ? "livrée" : tracking ? `colis ${tracking}` : shipped ? "expédiée" : "date de livraison reçue"} (GOAT).`);
  }
  return { matched, said };
}
