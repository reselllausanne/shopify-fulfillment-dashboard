import { NextRequest } from "next/server";
import { errorJson, okJson, readJson } from "@/lib/partnerAccounts/http";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { previewToken, setPasswordWithToken } from "@/lib/partnerAccounts/invitations";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Who an invitation or reset link is for (nothing is used up). */
export async function GET(req: NextRequest) {
  try {
    const db = await getAccountsDb();
    const preview = await previewToken(db, req.nextUrl.searchParams.get("token"), requestMeta(req.headers));
    return okJson(preview);
  } catch (err) {
    return errorJson(err, "GET /api/partners/auth/set-password");
  }
}

/** Chooses the password with the link. The link works once; no session is opened (the user signs in next). */
export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const db = await getAccountsDb();
    await setPasswordWithToken(db, { token: body.token, password: body.password, meta: requestMeta(req.headers) });
    return okJson({ done: true });
  } catch (err) {
    return errorJson(err, "POST /api/partners/auth/set-password");
  }
}
