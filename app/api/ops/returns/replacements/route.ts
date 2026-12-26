import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { fetchShopProductVariants, fetchSizesOfVariantProduct, searchShopCatalog } from "@/shopify/returns/shopCatalogSearch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What the SAV can offer in exchange, while opening a return (/ops/retours/nouveau). Read only.
 *   POST { variantId }   the sizes of the article bought
 *   POST { q }           articles of the shop, by name or by reference
 *   POST { handle }      the sizes of one of them
 */
export async function POST(req: NextRequest) {
  if (!(await getOpsRoleFromRequest(req))) return NextResponse.json({ ok: false, message: "Connexion requise." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const text = (k: string) => String(body?.[k] ?? "").trim().slice(0, 255);
  try {
    if (text("variantId")) return NextResponse.json({ ok: true, ...(await fetchSizesOfVariantProduct(text("variantId"))) });
    if (text("handle")) return NextResponse.json({ ok: true, variants: await fetchShopProductVariants(text("handle")) });
    return NextResponse.json({ ok: true, products: await searchShopCatalog(text("q")) });
  } catch (err) {
    console.error("[OPS][RETURNS][REPLACEMENTS]", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, message: "Les tailles n'ont pas pu être lues : réessayer dans un instant." }, { status: 502 });
  }
}
