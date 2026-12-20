import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { hitView } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

const VIEWS: Record<string, string[]> = { new: ["NEW"], saved: ["SAVED"], bought: ["BOUGHT"], hidden: ["HIDDEN"] };

/** Listings kept by the searches, newest first. `view` = new | saved | bought | hidden. */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const statuses = VIEWS[String(sp.get("view") ?? "new")] ?? VIEWS.new!;
  const watchId = String(sp.get("watchId") ?? "").trim();
  const category = String(sp.get("category") ?? "").trim();
  const sort = sp.get("sort") === "profit" ? "profit" : "recent";
  const hits = await prisma.vintedHit.findMany({
    where: {
      status: { in: statuses },
      ...(watchId ? { watchId } : {}),
      ...(category ? { watch: { category } } : {}),
    },
    include: { watch: { select: { name: true, category: true } } },
    orderBy: sort === "profit" ? [{ profit: { sort: "desc", nulls: "last" } }, { firstSeenAt: "desc" }] : [{ firstSeenAt: "desc" }, { itemId: "desc" }],
    take: 120,
  });
  return NextResponse.json({ ok: true, hits: hits.map(hitView) });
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
