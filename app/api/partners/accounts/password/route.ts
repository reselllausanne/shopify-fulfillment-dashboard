import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requirePortalUser, setAccountSession } from "@/lib/partnerAccounts/http";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { changePassword } from "@/lib/partnerAccounts/members";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Changes the password. Every other session of this user stops working (session version + 1); this one gets a
 * fresh cookie so the person stays signed in.
 */
export async function POST(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req);
    const body = await readJson(req);
    const { sessionVersion } = await changePassword(await getAccountsDb(), actor, {
      current: body.current,
      next: body.next,
      meta: requestMeta(req.headers),
    });
    const res = okJson({ changed: true });
    await setAccountSession(res, { ...actor, sessionVersion });
    return res;
  } catch (err) {
    return errorJson(err, "POST /api/partners/accounts/password");
  }
}
