import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requirePortalUser } from "@/lib/partnerAccounts/http";
import { inviteUser } from "@/lib/partnerAccounts/invitations";
import { getProfile, listPartnerUsers } from "@/lib/partnerAccounts/members";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Users of the signed-in partner. OWNER only. */
export async function GET(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req, { owner: true });
    return okJson({ users: await listPartnerUsers(await getAccountsDb(), actor) });
  } catch (err) {
    return errorJson(err, "GET /api/partners/accounts/users");
  }
}

/** OWNER invites a MEMBER of his own partner. The partner and the role are decided here, never by the request. */
export async function POST(req: NextRequest) {
  try {
    const actor = await requirePortalUser(req, { owner: true });
    const body = await readJson(req);
    const db = await getAccountsDb();
    const me = await getProfile(db, actor);
    const result = await inviteUser(db, {
      partnerId: actor.partnerId,
      email: body.email,
      name: body.name,
      role: "MEMBER",
      inviter: { kind: "owner", userId: actor.userId, name: me.name },
    });
    return okJson(result, 201);
  } catch (err) {
    return errorJson(err, "POST /api/partners/accounts/users");
  }
}
