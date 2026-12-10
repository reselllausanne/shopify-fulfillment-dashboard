import { NextRequest } from "next/server";
import { errorJson, okJson, readJson } from "@/lib/partnerAccounts/http";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { requestPasswordReset } from "@/lib/partnerAccounts/invitations";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Asks for a reset link by email. The answer is identical for known and unknown addresses. */
export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const db = await getAccountsDb();
    // Links come from the configured public address only (a Host header is client-supplied); local dev may use the request's.
    const fallbackOrigin = process.env.NODE_ENV === "production" ? null : req.nextUrl.origin;
    await requestPasswordReset(db, { email: body.email, meta: requestMeta(req.headers) }, { fallbackOrigin });
    return okJson({ accepted: true });
  } catch (err) {
    return errorJson(err, "POST /api/partners/auth/forgot");
  }
}
