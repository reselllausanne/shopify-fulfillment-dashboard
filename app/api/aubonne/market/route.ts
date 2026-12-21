import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { marketPrices } from "@/lib/market/resalePrices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Scanner: what one pair sells for elsewhere (StockX and GOAT sales of 180 days, Google Shopping prices),
 * asked once a size is chosen. `?style=DD1391-100&size=42.5&gtin=…&name=…`
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const url = new URL(req.url);
  const style = String(url.searchParams.get("style") ?? "").trim().slice(0, 40);
  const size = String(url.searchParams.get("size") ?? "").trim().slice(0, 12);
  if (!style || !size) return NextResponse.json({ ok: false, error: "Code style et taille requis." }, { status: 400 });
  const gtin = String(url.searchParams.get("gtin") ?? "").replace(/\D/g, "").slice(0, 14) || null;
  const name = String(url.searchParams.get("name") ?? "").trim().slice(0, 200) || null;
  try {
    const market = await marketPrices({ styleColor: style, sizeEu: size, gtin, name });
    return NextResponse.json({ ok: true, market }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
