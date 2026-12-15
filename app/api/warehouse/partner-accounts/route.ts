import { NextRequest } from "next/server";
import { errorJson, okJson, readJson, requireStaff } from "@/lib/partnerAccounts/http";
import { createPartnerWithOwner, listPartnersWithUsers } from "@/lib/partnerAccounts/staff";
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
 */
export async function POST(req: NextRequest) {
  try {
    const staffLabel = await requireStaff(req);
    const body = await readJson(req);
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
