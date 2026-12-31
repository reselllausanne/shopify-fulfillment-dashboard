import { goatStyleId, goatUrl } from "@/lib/stockxBuyer/goatWatch";
import { goatUsesFor } from "@/pckt/goatPrices";
import { gtinSpellings } from "./bestSource";
import { gtinKey } from "./buyElsewhere";

/**
 * A customer pair whose size is on sale at a GOAT price (pckt/goatLane.ts): it is to be bought on GOAT, by hand.
 * Known from the GOAT link itself, so the row and the phone say it whether the automatic buyer runs or not.
 */
export type GoatSale = { usd: number; /** All in: shipping, VAT, import. */ chf: number; /** "12", "6.5", "s": GOAT's own size. */ sizeUs: string; url: string; goatId: number; slug: string | null };

type SaleUnit = { id: string; gtin: string | null; sku: string | null; sizeLabel: string | null };
type RawDb = { $queryRawUnsafe?: <T>(query: string, ...values: unknown[]) => Promise<T> };

const squash = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Pure: "12" → "US 12", "s" → "S": the size as a person picks it on the GOAT page. */
export const goatSizeWords = (size: string): string => (/^\d/.test(size) ? `US ${size}` : size.toUpperCase());

/** Pure: "IH4387-45 1/3" → "IH4387": the style id of a shop sku, without the size it ends with. */
export function styleOfSku(sku: string | null, sizeLabel: string | null): string | null {
  const s = String(sku ?? "").trim();
  if (!s || /^[a-z]{2,4}_/i.test(s)) return null;
  const size = String(sizeLabel ?? "").trim();
  return (size && s.endsWith(`-${size}`) ? s.slice(0, -(size.length + 1)) : goatStyleId(s)) || null;
}

/** The units on sale at a GOAT price, by unit id. Barcode first; a unit without one goes by style id and EU size. */
export async function goatSalesOf(db: unknown, units: SaleUnit[]): Promise<Map<string, GoatSale>> {
  const out = new Map<string, GoatSale>();
  const raw = db as RawDb;
  if (!units.length || typeof raw?.$queryRawUnsafe !== "function") return out;

  const idsByUnit = new Map<string, string[]>();
  const withGtin = units.filter((u) => gtinKey(u.gtin));
  const noGtin = units.flatMap((u) => {
    const style = gtinKey(u.gtin) ? null : styleOfSku(u.sku, u.sizeLabel);
    return style && squash(u.sizeLabel) ? [{ u, style }] : [];
  });
  const [byGtin, byStyle] = await Promise.all([
    withGtin.length
      ? raw.$queryRawUnsafe<Array<{ gtin: string; id: string }>>(
          `SELECT "gtin", "supplierVariantId" AS id FROM "SupplierVariant" WHERE "gtin" = ANY($1::text[]) AND "supplierVariantId" LIKE 'stx\\_%'`,
          [...new Set(withGtin.flatMap((u) => gtinSpellings(u.gtin)))]
        )
      : [],
    noGtin.length
      ? raw.$queryRawUnsafe<Array<{ style: string; size: string | null; id: string }>>(
          `SELECT p."styleId" AS style, kv."sizeEu" AS size, 'stx_' || kv."kickdbVariantId" AS id FROM "KickDBProduct" p JOIN "KickDBVariant" kv ON kv."productId" = p."id" WHERE p."styleId" = ANY($1::text[])`,
          [...new Set(noGtin.map((x) => x.style))]
        )
      : [],
  ]);
  for (const u of withGtin) idsByUnit.set(u.id, byGtin.filter((r) => gtinKey(r.gtin) === gtinKey(u.gtin)).map((r) => r.id));
  for (const { u, style } of noGtin) idsByUnit.set(u.id, byStyle.filter((r) => r.style === style && squash(r.size) === squash(u.sizeLabel)).map((r) => r.id));

  const uses = await goatUsesFor([...idsByUnit.values()].flat(), raw as Parameters<typeof goatUsesFor>[1]);
  for (const [unitId, ids] of idsByUnit) {
    const use = ids.map((id) => uses.get(id)).find(Boolean);
    if (use) out.set(unitId, { usd: use.usd, chf: use.chf, sizeUs: use.size, url: goatUrl(use.slug, use.name ?? ""), goatId: use.goatId, slug: use.slug });
  }
  return out;
}
