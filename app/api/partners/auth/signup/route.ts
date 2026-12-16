import { NextRequest, NextResponse } from "next/server";
import { isAccountError } from "@/lib/partnerAccounts/errors";
import { readJson, setAccountSession } from "@/lib/partnerAccounts/http";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { signUpPartner, signupOpen } from "@/lib/partnerAccounts/signup";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Is self sign-up open at all (a code is configured)? The page uses it to show the form or the application link. */
export async function GET() {
  return NextResponse.json({ ok: true, open: signupOpen() }, { headers: { "Cache-Control": "no-store" } });
}

/** Self sign-up from the invitation link: partner + owner created, signed in at once. */
export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const result = await signUpPartner(await getAccountsDb(), body, requestMeta(req.headers));
    const response = NextResponse.json({ ok: true, partnerKey: result.partnerKey, redirect: "/partners/dashboard" }, { headers: { "Cache-Control": "no-store" } });
    await setAccountSession(response, result);
    return response;
  } catch (error) {
    if (isAccountError(error)) return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: error.status });
    console.error("[PARTNER_SIGNUP] error:", (error as Error)?.message ?? error);
    return NextResponse.json({ ok: false, error: "Inscription impossible pour le moment. Réessayez dans un instant." }, { status: 500 });
  }
}
