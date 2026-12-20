import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { cleanWatchInput, stockxLinkData } from "@/lib/vintedMonitor/input";
import { getSettings } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/** Fields whose change makes the stored listings of the watch meaningless: they are cleared and the search starts again. */
const RESET_ON = ["query", "region", "strictWords", "excludeWords", "sizes", "conditions", "minPrice", "maxPrice", "resaleMode", "resalePrice", "resalePercent", "minProfit", "stockxId", "stockxSlug"];

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const existing = await prisma.vintedWatch.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ ok: false, error: "Recherche introuvable." }, { status: 404 });
    const body = (await req.json()) as Record<string, unknown>;
    const input = cleanWatchInput(body);
    const { stockxId, stockxSlug, stockxTitle, stockxSku, stockxImage, ...rest } = input;
    void stockxTitle;
    void stockxSku;
    void stockxImage;
    let link = {};
    const mode = rest.resaleMode ?? existing.resaleMode;
    const key = stockxId || stockxSlug;
    if (mode === "STOCKX" && key && key !== existing.stockxId && key !== existing.stockxSlug) {
      link = await stockxLinkData(key, (await getSettings()).resaleMarket);
    } else if (mode === "STOCKX" && !key && !existing.stockxId && !existing.stockxSlug) {
      return NextResponse.json({ ok: false, error: "Choisis le produit StockX de référence." }, { status: 400 });
    }
    if (mode === "MANUAL" && !(rest.resalePrice ?? (existing.resalePrice === null ? null : Number(existing.resalePrice)))) {
      return NextResponse.json({ ok: false, error: "Indique ton prix de revente." }, { status: 400 });
    }
    const reset = RESET_ON.some((k) => k in body);
    await prisma.$transaction(async (tx) => {
      await tx.vintedWatch.update({
        where: { id },
        // The usual Vinted price belongs to the old words and filters: it is measured again from scratch.
        data: { ...rest, ...(reset && mode !== "STOCKX" ? { refPrices: Prisma.DbNull } : {}), ...link, ...(reset ? { lastItemId: null, lastPolledAt: null, lastError: null } : {}) } as never,
      });
      // Listings she saved or bought stay; the rest was judged with the old rules.
      if (reset) await tx.vintedHit.deleteMany({ where: { watchId: id, status: { in: ["NEW", "HIDDEN"] } } });
    });
    return NextResponse.json({ ok: true, reset });
  } catch (err) {
    return NextResponse.json({ ok: false, error: String((err as Error)?.message ?? err).slice(0, 300) }, { status: 400 });
  }
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await prisma.vintedWatch.deleteMany({ where: { id } });
  return NextResponse.json({ ok: true });
}
