import { NextResponse } from "next/server";
import { isProKey } from "@/lib/pro/portal";
import { browseShopCatalog, fetchShopProductVariants, searchShopCatalog } from "@/shopify/returns/shopCatalogSearch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isProKey(request.headers.get("x-pro-key"))) return NextResponse.json({ error: "Lien invalide." }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const handle = params.get("handle")?.trim();
  if (handle) return NextResponse.json({ variants: await fetchShopProductVariants(handle) });
  const q = params.get("q")?.trim() ?? "";
  return NextResponse.json({ products: q.length >= 2 ? await searchShopCatalog(q) : await browseShopCatalog(24) });
}
