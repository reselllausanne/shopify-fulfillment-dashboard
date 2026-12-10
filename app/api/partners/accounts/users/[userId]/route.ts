import { NextRequest } from "next/server";
import { errorJson, okJson, requirePortalUser } from "@/lib/partnerAccounts/http";
import { removeMember } from "@/lib/partnerAccounts/members";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ userId: string }> };

/** OWNER removes a MEMBER of his own partner. A user of another partner answers "not found". */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  try {
    const actor = await requirePortalUser(req, { owner: true });
    const { userId } = await ctx.params;
    await removeMember(await getAccountsDb(), actor, userId);
    return okJson({ removed: true });
  } catch (err) {
    return errorJson(err, "DELETE /api/partners/accounts/users/[userId]");
  }
}
