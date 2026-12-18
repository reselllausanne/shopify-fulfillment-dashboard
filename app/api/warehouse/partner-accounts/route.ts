import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requireStaff } from "@/lib/partnerAccounts/http";
import { AccountError } from "@/lib/partnerAccounts/errors";
import { createPartnerWithOwner, listPartnersWithUsers, setPartnerActive } from "@/lib/partnerAccounts/staff";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Staff: every partner with its users and pending invitations. */
export async function GET(req: NextRequest) {
  try {
    await requireStaff(req);
    return okJson({ partners: await listPartnersWithUsers(await getAccountsDb()) });
  } catch (err) {
    return errorJson(err, "GET /api/warehouse/partner-accounts");
  }
}

/**
 * Staff: creates a partner (canonical UPPERCASE key, refused when the key exists in any case) and invites its
 * first OWNER. Without a configured mailer the invitation link is returned so staff can pass it on.
 * `{ action: "setPartnerActive", partnerId, active }` switches an existing partner off or on (never deletes it).
 */
export async function POST(req: NextRequest) {
  try {
    const staffLabel = await requireStaff(req);
    const body = await readJson(req);
    if (body.action === "setPartnerActive") {
      if (typeof body.partnerId !== "string" || typeof body.active !== "boolean") throw new AccountError("INVALID", "partnerId et active (vrai/faux) requis.", 400);
      return okJson(await setPartnerActive(await getAccountsDb(), { partnerId: body.partnerId, active: body.active }));
    }
    if (body.action !== undefined) throw new AccountError("UNKNOWN_ACTION", "Action inconnue.", 400);
    const result = await createPartnerWithOwner(
      await getAccountsDb(),
      { key: body.key, name: body.name, ownerEmail: body.ownerEmail, ownerName: body.ownerName, contactName: body.ownerName, staffLabel },
      { fallbackOrigin: req.nextUrl.origin }
    );
    return okJson(result, 201);
  } catch (err) {
    return errorJson(err, "POST /api/warehouse/partner-accounts");
  }
}
