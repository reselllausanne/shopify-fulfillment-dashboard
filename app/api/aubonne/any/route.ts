import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { scanAny } from "@/lib/market/anyScan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Scanner, any barcode: what it is, where it sells and at what price, what a Galaxus sale leaves, how well it may
 * sell. `?gtin=…` plus, for a pair, `style`, `size`, and the `name` when the scanner already knows it.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role)
    return NextResponse.json(
      { ok: false, error: "Non connecté." },
      { status: 401 },
    );
  const url = new URL(req.url);
  const gtin = String(url.searchParams.get("gtin") ?? "")
    .replace(/\D/g, "")
    .slice(0, 14);
  if (gtin.length < 8)
    return NextResponse.json(
      { ok: false, error: "Code-barres requis." },
      { status: 400 },
    );
  const opt = (k: string, max: number) =>
    String(url.searchParams.get(k) ?? "")
      .trim()
      .slice(0, max) || null;
  try {
    const scan = await scanAny({
      gtin,
      name: opt("name", 200),
      style: opt("style", 40),
      sizeEu: opt("size", 12),
    });
    return NextResponse.json(
      { ok: true, scan },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
