import type { NextRequest } from "next/server";
import { handleStaffPayoutRequest } from "@/lib/partnerPayouts/api/staff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

/** Staff payouts API (treasury). Staff cookie checked by proxy.ts, admin role and PARTNER_PAYOUTS checked again in the handler. */
async function handle(req: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params;
  return handleStaffPayoutRequest(req, path ?? []);
}

export const GET = handle;
export const POST = handle;
