import { prisma } from "@/app/lib/prisma";

type LineRef = { sku?: string | null; variantTitle?: string | null };

function normSize(v: string): string {
  return v.toUpperCase().replace(/^(EU|US)\s*/, "").replace(/\s+/g, "").replace(",", ".");
}

/**
 * GTIN for Shopify lines whose variant has no barcode: the Shopify location mirror maps
 * sku -> gtin; failing that the sku "<styleId>-<size>" is matched to KicksDB (style + size).
 * Returned map is keyed by sku.
 */
export async function resolveGtinsBySku(lines: LineRef[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const skus = [...new Set(lines.map((l) => String(l.sku ?? "").trim()).filter(Boolean))];
  if (!skus.length) return out;

  const mirror = await prisma.shopifyVariantLocationStock.findMany({
    where: { sku: { in: skus }, gtin: { not: null } },
    select: { sku: true, gtin: true },
    distinct: ["sku"],
  });
  for (const m of mirror) if (m.sku && m.gtin) out.set(m.sku, m.gtin);

  for (const line of lines) {
    const sku = String(line.sku ?? "").trim();
    if (!sku || out.has(sku)) continue;
    const cut = sku.lastIndexOf("-");
    if (cut <= 0) continue;
    const size = normSize(String(line.variantTitle ?? sku.slice(cut + 1)));
    if (!size) continue;
    const rows = await prisma.kickDBVariant.findMany({
      where: { gtin: { not: null }, product: { styleId: { equals: sku.slice(0, cut), mode: "insensitive" } } },
      select: { gtin: true, sizeEu: true, sizeUs: true },
    });
    const hit = rows.find((r) => normSize(String(r.sizeEu ?? "")) === size || normSize(String(r.sizeUs ?? "")) === size);
    if (hit?.gtin) out.set(sku, hit.gtin);
  }
  return out;
}
