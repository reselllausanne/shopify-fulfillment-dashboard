import { NextResponse } from "next/server";
import { isProKey, searchProCatalog } from "@/lib/pro/portal";
import { fetchShopProductVariants } from "@/shopify/returns/shopCatalogSearch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isProKey(request.headers.get("x-pro-key"))) return NextResponse.json({ error: "Lien invalide." }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const handle = params.get("handle")?.trim();
  if (handle) return NextResponse.json({ variants: await fetchShopProductVariants(handle) });
  try {
    return NextResponse.json(await searchProCatalog(params.get("q") ?? "", params.get("after")));
  } catch (error) {
    console.error("[PRO][CATALOG]", error);
    return NextResponse.json({ error: "Catalogue indisponible, réessayez." }, { status: 502 });
  }
}
