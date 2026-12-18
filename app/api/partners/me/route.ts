import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getPartnerSession } from "@/app/lib/partnerAuth";
import { getProfile } from "@/lib/partnerAccounts/members";
import { getAccountsDb } from "@/lib/partnerAccounts/types";
import { partnerHasDropshipping, partnerHidesSoldHistory } from "@/lib/partnerPortal/dropshipping";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  // `allowTermsPending`: this call is how the portal learns that the agreement has to be accepted first.
  const session = await getPartnerSession(req, { allowTermsPending: true });
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const partner = await (prisma as any).partner.findUnique({
    where: { id: session.partnerId },
    select: { id: true, key: true, name: true, active: true, defaultLeadTimeDays: true },
  });
  if (!partner) {
    return NextResponse.json({ error: "Partner not found" }, { status: 404 });
  }
  // Account sessions (email + password) also tell who is signed in; quick-access sessions have no user.
  let user: { id: string; email: string; name: string | null; role: "OWNER" | "MEMBER" } | null = null;
  if (session.userId) {
    try {
      const profile = await getProfile(await getAccountsDb(), {
        partnerId: session.partnerId,
        partnerKey: session.partnerKey,
        userId: session.userId,
        userRole: session.userRole === "MEMBER" ? "MEMBER" : "OWNER",
      });
      user = { id: profile.id, email: profile.email, name: profile.name, role: profile.accountRole };
    } catch {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }
  return NextResponse.json({ ok: true, partner: { ...partner, dropshipping: partnerHasDropshipping(String(partner.key)), hideSoldHistory: partnerHidesSoldHistory(String(partner.key)) }, user, termsPending: Boolean(session.termsPending) });
}

export async function PATCH(req: NextRequest) {
  const session = await getPartnerSession(req);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { defaultLeadTimeDays?: number | null };
  if (!("defaultLeadTimeDays" in body)) {
    return NextResponse.json({ ok: false, error: "defaultLeadTimeDays required" }, { status: 400 });
  }
  const raw = body.defaultLeadTimeDays;
  let value: number | null = null;
  if (raw !== null && raw !== undefined) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 365) {
      return NextResponse.json(
        { ok: false, error: "defaultLeadTimeDays must be between 0 and 365 or null" },
        { status: 400 }
      );
    }
    value = Math.round(n);
  }
  const partner = await (prisma as any).partner.update({
    where: { id: session.partnerId },
    data: { defaultLeadTimeDays: value },
    select: { id: true, key: true, name: true, active: true, defaultLeadTimeDays: true },
  });
  return NextResponse.json({ ok: true, partner });
}
