import { NextRequest } from "next/server";
import { acceptApplication, refuseApplication } from "@/lib/partnerAccounts/applications";
import { AccountError } from "@/lib/partnerAccounts/errors";
import { errorJson, okJson, readJson, requireStaff } from "@/lib/partnerAccounts/http";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Staff decides an application. `accept` creates the partner (UPPERCASE key, unique in any case) and sends the
 * OWNER invitation; `refuse` records the decision. There is no automatic acceptance.
 */
export async function POST(req: NextRequest, ctx: Ctx) {
  try {
    const staffLabel = await requireStaff(req);
    const { id } = await ctx.params;
    const body = await readJson(req);
    const db = await getAccountsDb();
    if (body.action === "accept") {
      const result = await acceptApplication(db, { id, key: body.key, name: body.name, decidedBy: staffLabel }, { fallbackOrigin: req.nextUrl.origin });
      return okJson(result);
    }
    if (body.action === "refuse") {
      await refuseApplication(db, { id, note: body.note, decidedBy: staffLabel });
      return okJson({ refused: true });
    }
    throw new AccountError("UNKNOWN_ACTION", "Action inconnue.", 400);
  } catch (err) {
    return errorJson(err, "POST /api/warehouse/partner-applications/[id]");
  }
}
