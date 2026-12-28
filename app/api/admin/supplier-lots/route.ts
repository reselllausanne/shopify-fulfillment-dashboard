import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { listLots, previewLots, saveLots, updateLots, type SaveRow } from "@/lib/supplierLots/db";
import { pushLots } from "@/lib/supplierLots/push";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** « Fournisseur test » (Admin): pairs standing at a supplier, offered on Galaxus at a typed price and quantity. */
async function isAdmin(req: NextRequest) {
  return (await getStaffRoleFromRequest(req)) === "admin";
}
const refused = () => NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: 403 });

export async function GET(req: NextRequest) {
  if (!(await isAdmin(req))) return refused();
  try {
    return NextResponse.json({ ok: true, rows: await listLots() });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!(await isAdmin(req))) return refused();
  const body = (await req.json().catch(() => ({}))) as { action?: string; text?: string; rows?: SaveRow[]; updates?: Parameters<typeof updateLots>[0] };
  try {
    if (body.action === "preview") return NextResponse.json({ ok: true, ...(await previewLots(String(body.text ?? ""))) });
    if (body.action === "save") {
      const keys = await saveLots(body.rows ?? []);
      pushLots(keys, { sheets: true });
      return NextResponse.json({ ok: true, saved: keys.length, rows: await listLots() });
    }
    if (body.action === "update") {
      const keys = await updateLots(body.updates ?? []);
      pushLots(keys, { sheets: false });
      return NextResponse.json({ ok: true, saved: keys.length, rows: await listLots() });
    }
    return NextResponse.json({ ok: false, error: "Action inconnue." }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 400 });
  }
}
