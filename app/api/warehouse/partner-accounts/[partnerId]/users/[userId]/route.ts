import { NextRequest } from "next/server";
import { AccountError } from "@/lib/partnerAccounts/errors";
import { errorJson, okJson, readJson, requireStaff } from "@/lib/partnerAccounts/http";
import { applyStaffUserAction, type StaffUserAction } from "@/lib/partnerAccounts/staff";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ partnerId: string; userId: string }> };

const ACTIONS: StaffUserAction[] = ["disable", "enable", "unlock", "remove"];

/** Staff: disable, enable, unlock or remove a user of the partner named in the path. */
export async function POST(req: NextRequest, ctx: Ctx) {
  try {
    await requireStaff(req);
    const { partnerId, userId } = await ctx.params;
    const body = await readJson(req);
    const action = ACTIONS.find((a) => a === body.action);
    if (!action) throw new AccountError("UNKNOWN_ACTION", "Action inconnue.", 400);
    await applyStaffUserAction(await getAccountsDb(), { partnerId, userId, action });
    return okJson({ done: true });
  } catch (err) {
    return errorJson(err, "POST /api/warehouse/partner-accounts/[partnerId]/users/[userId]");
  }
}
