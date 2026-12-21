import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";

export const dynamic = "force-dynamic";
const STATUSES = new Set(["NEW", "SAVED", "HIDDEN", "BOUGHT"]);

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { status?: unknown };
  const status = String(body.status ?? "").toUpperCase();
  if (!STATUSES.has(status)) return NextResponse.json({ ok: false, error: "Statut inconnu." }, { status: 400 });
  const hit = await prisma.vintedHit.findUnique({ where: { id }, select: { itemId: true } });
  if (!hit) return NextResponse.json({ ok: false, error: "Annonce introuvable." }, { status: 404 });
  // The same Vinted listing can sit under several searches: her choice applies to all of them.
  await prisma.vintedHit.updateMany({ where: { itemId: hit.itemId }, data: { status } });
  return NextResponse.json({ ok: true });
}
