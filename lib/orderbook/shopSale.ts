import type { NtfyMessage } from "@/lib/notify/ntfy";

/**
 * A pair sold from a shop we read each night (Companys, Tally Weijl: docs/SCRAPED-SHOPS.md). Nobody sends it by itself
 * and no robot buys it: a person orders it on the shop's page. The row of « À acheter » and the phone say where, at
 * which price and in which size as the shop writes it.
 */
export const SCRAPED_SHOPS: Readonly<Record<string, string>> = { CPY: "Companys", TLY: "Tally Weijl" };

export type ShopSale = {
  shop: string;
  /** The shop's own page of the article. */
  url: string;
  /** What one piece costs in the shop, without its delivery. */
  buyChf: number;
  /** The size as the shop writes it. */
  shopSize: string | null;
  /** The last read of the shop still had enough pieces to sell. */
  onSale: boolean;
  readAt: string | null;
};

/** Pure: "CPY_4066…" → "Companys"; null for every other offer key. */
export function scrapedShopOf(key: string | null | undefined): string | null {
  const prefix = /^([A-Za-z]{3})_/.exec(String(key ?? "").trim())?.[1];
  return prefix ? (SCRAPED_SHOPS[prefix.toUpperCase()] ?? null) : null;
}

type VariantRow = { providerKey: string | null; stock: number | null; manualNote: string | null; lastSyncAt: Date | null };
type SaleDb = { supplierVariant?: { findMany: (args: never) => Promise<unknown> } };

/** Pure: what the nightly reader noted about the offer; null when the note has no page or no price. */
export function shopSaleFromRow(row: VariantRow): ShopSale | null {
  const shop = scrapedShopOf(row.providerKey);
  if (!shop) return null;
  let note: Record<string, unknown>;
  try {
    note = JSON.parse(row.manualNote ?? "") as Record<string, unknown>;
  } catch {
    return null;
  }
  const url = typeof note?.productUrl === "string" && /^https:\/\//.test(note.productUrl) ? note.productUrl : null;
  const buyChf = Number(note?.buyChf);
  if (!url || !(buyChf > 0)) return null;
  return {
    shop,
    url,
    buyChf,
    shopSize: typeof note.shopSize === "string" && note.shopSize.trim() ? note.shopSize.trim() : null,
    onSale: Number(row.stock ?? 0) > 0,
    readAt: row.lastSyncAt ? new Date(row.lastSyncAt).toISOString() : null,
  };
}

/** The units sold from a shop we read, by unit id. No query when there is none. */
export async function shopSalesOf(db: unknown, units: Array<{ id: string; sku: string | null }>): Promise<Map<string, ShopSale>> {
  const out = new Map<string, ShopSale>();
  const ours = units.filter((u) => scrapedShopOf(u.sku));
  const table = (db as SaleDb)?.supplierVariant;
  if (!ours.length || !table) return out;
  const keys = [...new Set(ours.map((u) => String(u.sku).trim()))];
  const rows = (await table.findMany({
    where: { providerKey: { in: keys } },
    select: { providerKey: true, stock: true, manualNote: true, lastSyncAt: true },
  } as never)) as VariantRow[];
  const byKey = new Map(rows.map((r) => [String(r.providerKey), shopSaleFromRow(r)]));
  for (const u of ours) {
    const sale = byKey.get(String(u.sku).trim());
    if (sale) out.set(u.id, sale);
  }
  return out;
}

export type ShopAlertUnit = { id: string; lineRef: string; sku: string | null; sizeLabel: string | null; orderRef: string; productName: string; orderedAt: Date | string };

/** Pure: what the phone says for one order line, whatever its quantity. */
export function shopOrderMessage(u: ShopAlertUnit, quantity: number, s: ShopSale): NtfyMessage {
  const size = s.shopSize ?? u.sizeLabel;
  return {
    title: `À acheter chez ${s.shop} : ${u.orderRef}`,
    message: `${quantity > 1 ? `${quantity} × ` : ""}${u.productName}${size ? ` · taille ${size}` : ""}\n${s.buyChf.toFixed(2)} CHF pièce${s.onSale ? "" : ", stock bas à la dernière lecture"}.\nPuis noter l'achat dans « À acheter ».`,
    priority: "high",
    tags: ["shopping"],
    click: s.url,
    dedupeKey: `shop-order:${u.lineRef}`,
    dedupeTtlMs: 30 * 86_400_000,
  };
}
