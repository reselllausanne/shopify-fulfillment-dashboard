import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requirePortalUser } from "@/lib/partnerAccounts/http";
import { getProfile, updateProfile } from "@/lib/partnerAccounts/members";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req);
    return okJson(await getProfile(await getAccountsDb(), actor));
  } catch (err) {
    return errorJson(err, "GET /api/partners/accounts/profile");
  }
}

/** Name and notification preferences of the signed-in user. */
export async function PATCH(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req);
    const body = await readJson(req);
    return okJson(await updateProfile(await getAccountsDb(), actor, body));
  } catch (err) {
    return errorJson(err, "PATCH /api/partners/accounts/profile");
  }
}
