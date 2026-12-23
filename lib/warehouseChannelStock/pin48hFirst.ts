import type { Query } from "./load";

/**
 * Théo, 2026-12-23: in the express collection the pairs on our shelf (48 h) must come first. Shopify cannot sort a
 * collection by a metafield, so the collection is switched to manual order once (Shopify keeps the order it showed)
 * and every run moves the shelf products to the top, in the order they already had. Products that left the shelf
 * simply fall to just below the block; everything else keeps its place, new products join at the end.
 *
 * Collections by handle in WAREHOUSE_48H_FIRST_COLLECTIONS (comma list, default express-delivery, needoh, pokemon;
 * "off" disables). NeeDoh: on 2026-12-23 our 166 squishies sat at places 50 and 81 of the collection.
 */

export type Pin48hShop = {
  /** null when the collection does not exist. */
  collection(handle: string): Promise<{ id: string; sortOrder: string } | null>;
  /** Product ids (gid) in the order the shop shows them. */
  orderedProductIds(collectionId: string): Promise<string[]>;
  setManualSort(collectionId: string): Promise<void>;
  /** Applies the moves in order (Shopify: collectionReorderProducts, 250 per call). */
  reorder(collectionId: string, moves: Array<{ id: string; newPosition: number }>): Promise<void>;
};

export type Pin48hReport = { handle: string; shelf: number; moves: number; switchedToManual: boolean; skipped: string | null };

export const DEFAULT_48H_FIRST = "express-delivery,needoh,pokemon";

export function pin48hCollections(raw = process.env.WAREHOUSE_48H_FIRST_COLLECTIONS): string[] {
  const v = String(raw ?? DEFAULT_48H_FIRST).trim();
  if (!v || v.toLowerCase() === "off") return [];
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

/** The moves that put `shelf` products first, keeping their relative order; [] when the top is already right. */
export function pinMoves(ordered: string[], shelf: Set<string>): Array<{ id: string; newPosition: number }> {
  const want = ordered.filter((id) => shelf.has(id));
  let first = 0;
  while (first < want.length && ordered[first] === want[first]) first++;
  return want.slice(first).map((id, i) => ({ id, newPosition: first + i }));
}

export async function pin48hFirst(input: { q: Query; shop: Pin48hShop; live: boolean; handles?: string[] }): Promise<Pin48hReport[]> {
  const rows = await input.q<{ productId: string | null }>(
    `SELECT DISTINCT "productId" FROM "WarehouseShopifyListing" WHERE qty > 0 AND "variantId" IS NOT NULL AND "productId" IS NOT NULL`
  );
  const shelf = new Set(rows.map((r) => String(r.productId)));
  const out: Pin48hReport[] = [];
  for (const handle of input.handles ?? pin48hCollections()) {
    const report: Pin48hReport = { handle, shelf: 0, moves: 0, switchedToManual: false, skipped: null };
    out.push(report);
    const c = await input.shop.collection(handle);
    if (!c) {
      report.skipped = "collection not found";
      continue;
    }
    if (!shelf.size) {
      report.skipped = "no pair on the shelf in the warehouse table: order left as it is";
      continue;
    }
    const ordered = await input.shop.orderedProductIds(c.id);
    const moves = pinMoves(ordered, shelf);
    report.shelf = ordered.filter((id) => shelf.has(id)).length;
    report.moves = moves.length;
    if (!input.live) {
      report.switchedToManual = c.sortOrder !== "MANUAL";
      continue;
    }
    if (c.sortOrder !== "MANUAL") {
      await input.shop.setManualSort(c.id);
      report.switchedToManual = true;
    }
    if (moves.length) await input.shop.reorder(c.id, moves);
  }
  return out;
}
