import { NextRequest, NextResponse } from "next/server";
import { loginWithPassword } from "@/lib/partnerAccounts/login";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { getAccountsDb } from "@/lib/partnerAccounts/types";
import { readJson, setAccountSession } from "@/lib/partnerAccounts/http";
import { isAccountError } from "@/lib/partnerAccounts/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Email + password login of a partner account. Failures answer one generic message (401) whatever the cause;
 * repeated failures answer 429. The cookie is the usual partner cookie, carrying userId, role and session version.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const db = await getAccountsDb();
    const result = await loginWithPassword(db, { email: body.email, password: body.password, meta: requestMeta(req.headers) });
    if (!result.ok) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (result.retryAfterSeconds) headers["Retry-After"] = String(result.retryAfterSeconds);
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status, headers });
    }
    const response = NextResponse.json(
      { ok: true, success: true, partnerKey: result.partnerKey, redirect: "/partners/dashboard" },
      { headers: { "Cache-Control": "no-store" } }
    );
    await setAccountSession(response, result);
    return response;
  } catch (error) {
    if (isAccountError(error)) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    console.error("[PARTNER_AUTH] Login error:", (error as Error)?.message ?? error);
    return NextResponse.json({ ok: false, error: "Connexion impossible. Réessayez dans un instant." }, { status: 500 });
  }
}
