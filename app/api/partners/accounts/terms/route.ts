import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requirePortalUser } from "@/lib/partnerAccounts/http";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { acceptTerms, getTermsStatus } from "@/lib/partnerAccounts/terms";
import { invalidateSessionCache } from "@/lib/partnerAccounts/sessionCheck";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The active deposit agreement and whether it was accepted. Open to a user whose terms are still pending. */
export async function GET(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req, { allowTermsPending: true });
    const status = await getTermsStatus(await getAccountsDb(), actor.partnerId);
    return okJson({ ...status, canAccept: actor.userRole === "OWNER" });
  } catch (err) {
    return errorJson(err, "GET /api/partners/accounts/terms");
  }
}

/** The OWNER accepts the active version. */
export async function POST(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req, { owner: true, allowTermsPending: true });
    const body = await readJson(req);
    const status = await acceptTerms(await getAccountsDb(), actor, { agreementId: body.agreementId, meta: requestMeta(req.headers) });
    invalidateSessionCache();
    return okJson({ ...status, canAccept: true });
  } catch (err) {
    return errorJson(err, "POST /api/partners/accounts/terms");
  }
}
