import { prisma } from "@/app/lib/prisma";
import { expandGtinsForDbLookup } from "@/galaxus/stx/purchaseUnits";

/** StockX / KickDB product photo for a GTIN. Missing → no entry. */
export async function loadImagesByGtin(gtins: Iterable<string | null | undefined>): Promise<Map<string, string>> {
  const raw = [...new Set([...gtins].map((g) => String(g ?? "").trim()).filter(Boolean))];
  const out = new Map<string, string>();
  if (!raw.length) return out;
  const lookup = expandGtinsForDbLookup(raw);
  const rows = await prisma.kickDBVariant.findMany({
    where: { OR: [{ gtin: { in: lookup } }, { ean: { in: lookup } }] },
    select: { gtin: true, ean: true, product: { select: { imageUrl: true } } },
  });
  const byKey = new Map<string, string>();
  for (const row of rows) {
    const url = String(row.product?.imageUrl ?? "").trim();
    if (!url) continue;
    if (row.gtin) byKey.set(row.gtin.replace(/\D/g, "").replace(/^0+/, ""), url);
    if (row.ean) byKey.set(row.ean.replace(/\D/g, "").replace(/^0+/, ""), url);
  }
  for (const g of raw) {
    const url = byKey.get(g.replace(/\D/g, "").replace(/^0+/, ""));
    if (url) out.set(g, url);
  }
  return out;
}
