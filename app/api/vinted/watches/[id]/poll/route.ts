import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { pollWatch, pollsLeftToday } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/** "Vérifier maintenant": one search right away, at most once every 30 s per watch. */
export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const watch = await prisma.vintedWatch.findUnique({ where: { id }, select: { lastPolledAt: true } });
  if (!watch) return NextResponse.json({ ok: false, error: "Recherche introuvable." }, { status: 404 });
  if (watch.lastPolledAt && Date.now() - watch.lastPolledAt.getTime() < 30_000) {
    return NextResponse.json({ ok: true, skipped: true });
  }
  if ((await pollsLeftToday()) <= 0) {
    return NextResponse.json({ ok: false, error: "Le nombre de vérifications du jour est atteint. Ça repart demain." }, { status: 429 });
  }
  const result = await pollWatch(id);
  return NextResponse.json({ ok: result.ok, result, error: result.error }, { status: result.ok ? 200 : 502 });
}
