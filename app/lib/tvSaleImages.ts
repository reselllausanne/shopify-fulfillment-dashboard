import { prisma } from "@/app/lib/prisma";
import { expandGtinsForDbLookup } from "@/galaxus/stx/purchaseUnits";
import { pickGalaxusProductImageList } from "@/galaxus/exports/productImages";

function gtinKey(gtin: string): string {
  return gtin.replace(/\D/g, "").replace(/^0+/, "");
}

/** Photo for a GTIN: KickDB/StockX first, else supplier row (NER images live in SupplierVariant.images). */
export async function loadImagesByGtin(gtins: Iterable<string | null | undefined>): Promise<Map<string, string>> {
  const raw = [...new Set([...gtins].map((g) => String(g ?? "").trim()).filter(Boolean))];
  const out = new Map<string, string>();
  if (!raw.length) return out;
  const lookup = expandGtinsForDbLookup(raw);
  const byKey = new Map<string, string>();

  const kick = await prisma.kickDBVariant.findMany({
    where: { OR: [{ gtin: { in: lookup } }, { ean: { in: lookup } }] },
    select: { gtin: true, ean: true, product: { select: { imageUrl: true } } },
  });
  for (const row of kick) {
    const url = String(row.product?.imageUrl ?? "").trim();
    if (!url) continue;
    if (row.gtin) byKey.set(gtinKey(row.gtin), url);
    if (row.ean) byKey.set(gtinKey(row.ean), url);
  }

  const missing = raw.filter((g) => !byKey.has(gtinKey(g)));
  if (missing.length) {
    const variants = await prisma.supplierVariant.findMany({
      where: { gtin: { in: expandGtinsForDbLookup(missing) } },
      select: { gtin: true, providerKey: true, images: true, sourceImageUrl: true, hostedImageUrl: true },
    });
    for (const v of variants) {
      if (!v.gtin) continue;
      const key = gtinKey(v.gtin);
      if (byKey.has(key)) continue;
      const url = pickGalaxusProductImageList(v)[0];
      if (url) byKey.set(key, url);
    }
  }

  for (const g of raw) {
    const url = byKey.get(gtinKey(g));
    if (url) out.set(g, url);
  }
  return out;
}
