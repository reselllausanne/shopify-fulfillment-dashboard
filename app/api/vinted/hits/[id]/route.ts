import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";

export const dynamic = "force-dynamic";
const STATUSES = new Set(["NEW", "SAVED", "HIDDEN", "BOUGHT"]);

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { status?: unknown };
  const status = String(body.status ?? "").toUpperCase();
  if (!STATUSES.has(status)) return NextResponse.json({ ok: false, error: "Statut inconnu." }, { status: 400 });
  const r = await prisma.vintedHit.updateMany({ where: { id }, data: { status } });
  return NextResponse.json({ ok: r.count === 1 });
}
