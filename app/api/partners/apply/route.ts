import { NextRequest } from "next/server";
import { submitApplication } from "@/lib/partnerAccounts/applications";
import { errorJson, okJson, readJson } from "@/lib/partnerAccounts/http";
import { requestMeta } from "@/lib/partnerAccounts/identity";
import { getAccountsDb } from "@/lib/partnerAccounts/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Public application form. Stores a PENDING row; nothing is created or sent until staff decides. */
export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const db = await getAccountsDb();
    await submitApplication(db, body, requestMeta(req.headers));
    return okJson({ accepted: true });
  } catch (err) {
    return errorJson(err, "POST /api/partners/apply");
  }
}
