import { NextRequest } from "next/server";
import { listApplications } from "@/lib/partnerAccounts/applications";
import { errorJson, okJson, requireStaff } from "@/lib/partnerAccounts/http";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Staff: applications to become a depositor (`?status=PENDING|ACCEPTED|REFUSED`). */
export async function GET(req: NextRequest) {
  try {
    await requireStaff(req);
    const items = await listApplications(await getAccountsDb(), { status: req.nextUrl.searchParams.get("status") });
    return okJson({ items });
  } catch (err) {
    return errorJson(err, "GET /api/warehouse/partner-applications");
  }
}
