import { NextRequest } from "next/server";
import { errorJson, okJson, requireStaff } from "@/lib/partnerAccounts/http";
import { checkPartnerKey } from "@/lib/partnerAccounts/staff";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Staff: is this key free in every casing? Read only. */
export async function GET(req: NextRequest) {
  try {
    await requireStaff(req);
    return okJson(await checkPartnerKey(await getAccountsDb(), req.nextUrl.searchParams.get("key")));
  } catch (err) {
    return errorJson(err, "GET /api/warehouse/partner-accounts/check-key");
  }
}
