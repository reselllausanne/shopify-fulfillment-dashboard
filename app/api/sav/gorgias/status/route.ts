import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { isSavActionsEnabled } from "@/lib/sav/actions";
import { canWriteGorgias, getAccount, gorgiasEnvStatus } from "@/lib/sav/gorgias";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Is Gorgias wired? The variables missing or unreadable (names only, never a value), whether replies and notes
 * may leave the app, and with `?check=1` a live read of the account (GET /api/account) when everything is set.
 */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const setup = gorgiasEnvStatus(process.env);
  let check: { ok: true; account: { domain: string | null; status: string | null } } | { ok: false; error: string } | null = null;
  if (setup.configured && req.nextUrl.searchParams.get("check") === "1") {
    const res = await getAccount();
    check = res.ok ? { ok: true, account: res.data } : { ok: false, error: res.error };
  }
  return NextResponse.json(
    { ok: true, role, ...setup, savActionsEnabled: isSavActionsEnabled(), writesEnabled: canWriteGorgias(), check },
    { headers: { "Cache-Control": "no-store" } }
  );
}
