import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadOpenOrders, loadSalesIndex, scanAubonneCode } from "@/lib/aubonne/opportunity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Scanner Aubonne: one box barcode or one Nike style code → resale value, our demand, and the
 * highest tag price worth paying. `?warm=1` loads the sales index ahead of the first scan.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  const url = new URL(req.url);
  try {
    if (url.searchParams.get("warm")) {
      const [index] = await Promise.all([loadSalesIndex(), loadOpenOrders()]);
      return NextResponse.json({ ok: true, salesAt: index.at }, { headers: { "Cache-Control": "no-store" } });
    }
    const code = String(url.searchParams.get("code") ?? "").trim().slice(0, 40);
    if (!code) return NextResponse.json({ ok: false, error: "Code manquant." }, { status: 400 });
    const result = await scanAubonneCode(code);
    return NextResponse.json(result, { status: result.ok ? 200 : 404, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
