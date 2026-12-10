import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requireStaff } from "@/lib/partnerAccounts/http";
import { inviteUser } from "@/lib/partnerAccounts/invitations";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ partnerId: string }> };

/** Staff: invites a user (OWNER or MEMBER) to a partner, or sends a fresh link to a user still invited. */
export async function POST(req: NextRequest, ctx: Ctx) {
  try {
    const staffLabel = await requireStaff(req);
    const { partnerId } = await ctx.params;
    const body = await readJson(req);
    const role = body.role === "OWNER" ? "OWNER" : "MEMBER";
    const result = await inviteUser(
      await getAccountsDb(),
      { partnerId, email: body.email, name: body.name, role, inviter: { kind: "staff", label: staffLabel } },
      { fallbackOrigin: req.nextUrl.origin }
    );
    return okJson(result, 201);
  } catch (err) {
    return errorJson(err, "POST /api/warehouse/partner-accounts/[partnerId]/users");
  }
}
