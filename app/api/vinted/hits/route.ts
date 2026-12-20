import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { hitView } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

const VIEWS: Record<string, string[]> = { new: ["NEW"], saved: ["SAVED"], bought: ["BOUGHT"], hidden: ["HIDDEN"] };

/**
 * Listings kept by the searches, newest first, each Vinted listing once even when several searches caught it.
 * `view` = new | saved | bought | hidden; `before` = ISO date of the last one shown, for the next page.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const statuses = VIEWS[String(sp.get("view") ?? "new")] ?? VIEWS.new!;
  const watchId = String(sp.get("watchId") ?? "").trim();
  const category = String(sp.get("category") ?? "").trim();
  const beforeRaw = String(sp.get("before") ?? "").trim();
  const before = beforeRaw && !Number.isNaN(Date.parse(beforeRaw)) ? new Date(beforeRaw) : null;
  const PAGE = 60;
  const rows = await prisma.vintedHit.findMany({
    where: {
      status: { in: statuses },
      ...(watchId ? { watchId } : {}),
      ...(category ? { watch: { category } } : {}),
      ...(before ? { firstSeenAt: { lt: before } } : {}),
    },
    include: { watch: { select: { name: true, category: true } } },
    orderBy: [{ firstSeenAt: "desc" }, { itemId: "desc" }],
    take: PAGE * 3,
  });
  const seen = new Set<string>();
  const unique = rows.filter((h) => (seen.has(h.itemId) ? false : (seen.add(h.itemId), true)));
  const page = unique.slice(0, PAGE);
  return NextResponse.json({ ok: true, hits: page.map(hitView), more: unique.length > PAGE || rows.length === PAGE * 3 });
}

/** "Tout masquer": clears the new listings of the current filter. */
export async function DELETE(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const watchId = String(sp.get("watchId") ?? "").trim();
  const category = String(sp.get("category") ?? "").trim();
  const r = await prisma.vintedHit.updateMany({
    where: { status: "NEW", ...(watchId ? { watchId } : {}), ...(category ? { watch: { category } } : {}) },
    data: { status: "HIDDEN" },
  });
  return NextResponse.json({ ok: true, hidden: r.count });
}
