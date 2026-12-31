import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { pickedSizeCost, purchaseCosts } from "@/lib/sav/exchangeCost";
import { fetchShopProductVariants, fetchSizesOfVariantProduct, searchShopCatalog, type ShopCatalogVariant } from "@/shopify/returns/shopCatalogSearch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What the SAV can offer in exchange, while opening a return (/ops/retours/nouveau). Read only.
 *   POST { variantId }   the sizes of the article bought
 *   POST { q }           articles of the shop, by name or by reference
 *   POST { handle }      the sizes of one of them
 *   POST { check }       one size picked, a `dear` one: its cost with GOAT too. `goatDown`: no answer, ask again
 * `paid` with it: what the customer paid. Each size comes with what it costs us on StockX (`cost`, lib/sav/exchangeCost.ts)
 * when it is known; `dear`: far dearer there or not to be had, GOAT is looked at once the size is picked.
 */
async function withCosts(article: { title: string | null; paid: number | null }, variants: ShopCatalogVariant[]) {
  const { costs, dear } = await purchaseCosts(article, variants.map((v) => ({ variantId: v.variantId, sku: v.sku, barcode: v.barcode, size: v.optionLabel ?? v.title, price: v.unitPrice, available: v.available })));
  return { variants: variants.map((v) => ({ ...v, cost: costs.get(v.variantId) ?? null, dear: dear.has(v.variantId) })) };
}

export async function POST(req: NextRequest) {
  if (!(await getOpsRoleFromRequest(req))) return NextResponse.json({ ok: false, message: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const text = (k: string) => String(body?.[k] ?? "").trim().slice(0, 255);
  const paid = typeof body?.paid === "number" && body.paid > 0 ? body.paid : null;
  try {
    if (text("check").startsWith("gid://shopify/ProductVariant/")) return NextResponse.json({ ok: true, ...(await pickedSizeCost(text("check"), paid)) });
    if (text("variantId")) {
      const { title, variants } = await fetchSizesOfVariantProduct(text("variantId"));
      return NextResponse.json({ ok: true, title, ...(await withCosts({ title, paid }, variants)) });
    }
    if (text("handle")) {
      const handle = text("handle");
      return NextResponse.json({ ok: true, ...(await withCosts({ title: handle.replace(/-/g, " "), paid }, await fetchShopProductVariants(handle))) });
    }
    return NextResponse.json({ ok: true, products: await searchShopCatalog(text("q")) });
  } catch (err) {
    console.error("[OPS][RETURNS][REPLACEMENTS]", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, message: "Les tailles n'ont pas pu être lues : réessayer dans un instant." }, { status: 502 });
  }
}
