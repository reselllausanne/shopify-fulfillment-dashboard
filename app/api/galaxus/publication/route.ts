import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadPublicationOverview, searchPublication } from "@/galaxus/portalReport/publicationView";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Read-only "Galaxus publication audit" data.
 * NOTE: `/api/galaxus/*` is a public prefix in proxy.ts (no auth there), and this payload lists
 * ProviderKeys/GTINs/prices -> the route enforces the staff admin cookie itself.
 *
 *   GET /api/galaxus/publication            overview (latest report, supplier x code, history, sent vs reported)
 *   GET /api/galaxus/publication?q=<gtin|providerKey>   errors of the latest report for that product
 */
export async function GET(request: NextRequest) {
  const role = await getStaffRoleFromRequest(request);
  if (role !== "admin") {
    return NextResponse.json({ ok: false, error: "Forbidden", details: "Admin login required." }, { status: role ? 403 : 401 });
  }
  try {
    const q = request.nextUrl.searchParams.get("q")?.trim() ?? "";
    if (q) {
      if (q.length > 64) return NextResponse.json({ ok: false, error: "q too long" }, { status: 400 });
      const result = await searchPublication(prisma, q);
      return NextResponse.json({ ok: true, ...result });
    }
    const overview = await loadPublicationOverview(prisma);
    return NextResponse.json({ ok: true, ...overview });
  } catch (error: any) {
    console.error("[GALAXUS][PUBLICATION] failed:", error);
    return NextResponse.json({ ok: false, error: error?.message ?? "failed" }, { status: 500 });
  }
}
