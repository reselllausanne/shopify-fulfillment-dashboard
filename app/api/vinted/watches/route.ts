import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { cleanWatchInput, seedsFromText, stockxLinkData } from "@/lib/vintedMonitor/input";
import { getSettings, pollWatch } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/** One search after the other: the id clock is shared and the pckt pacing too. */
async function fillInBackground(ids: string[]): Promise<void> {
  for (const id of ids) {
    const r = await pollWatch(id).catch((err) => ({ ok: false, error: String((err as Error)?.message ?? err) }));
    if (!r.ok) console.warn("[vinted-monitor] first fill failed", { id, error: (r as { error?: string }).error });
  }
}
const MAX_WATCHES = 60;

/**
 * Create searches. `text` = what she typed or pasted: one search per line (words or Vinted links). The other
 * fields (category, price, sizes…) apply to all of them. The new searches then fill their history (the last
 * VINTED_HISTORY_HOURS, up to 20 Vinted pages each) one after the other in the background: the answer comes at once
 * and the listings appear on the page as they arrive.
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const { query: _q, name: _n, ...commonBody } = body;
    void _q;
    void _n;
    const common = cleanWatchInput(commonBody);
    const seeds = await seedsFromText(String(body.text ?? body.query ?? "").slice(0, 4000));
    if (seeds.length === 0) return NextResponse.json({ ok: false, error: "Écris ce que tu cherches." }, { status: 400 });
    const existing = await prisma.vintedWatch.findMany({ select: { query: true } });
    if (existing.length + seeds.length > MAX_WATCHES) {
      return NextResponse.json({ ok: false, error: `Maximum ${MAX_WATCHES} recherches : supprime-en d'abord.` }, { status: 400 });
    }
    const known = new Set(existing.map((w) => w.query.toLowerCase()));
    const fresh = seeds.filter((s) => !known.has(s.query.toLowerCase()));
    if (fresh.length === 0) return NextResponse.json({ ok: false, error: "Tu as déjà cette recherche." }, { status: 400 });

    const { stockxId, stockxSlug, ...rest } = common;
    let link = {};
    if (rest.resaleMode === "STOCKX") {
      const key = stockxId || stockxSlug;
      if (!key) return NextResponse.json({ ok: false, error: "Choisis le produit StockX de référence." }, { status: 400 });
      link = await stockxLinkData(key, (await getSettings()).resaleMarket);
    }
    if (rest.resaleMode === "MANUAL" && !rest.resalePrice) {
      return NextResponse.json({ ok: false, error: "Indique ton prix de revente." }, { status: 400 });
    }

    const ids: string[] = [];
    for (const seed of fresh) {
      const watch = await prisma.vintedWatch.create({
        data: {
          ...rest,
          ...link,
          name: seed.name,
          query: seed.query,
          category: rest.category ?? seed.category,
          maxPrice: rest.maxPrice ?? seed.maxPrice,
          minPrice: rest.minPrice ?? seed.minPrice,
          sourceUrl: seed.sourceUrl,
          // Taken by the background fill below; the loop takes it back if that fill dies (deploy).
          lastPolledAt: new Date(),
        } as never,
      });
      ids.push(watch.id);
    }
    void fillInBackground(ids);
    return NextResponse.json({ ok: true, created: ids.length, skipped: seeds.length - fresh.length });
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: (message.startsWith("pckt") ? "Vinted n'a pas répondu, réessaie." : message).slice(0, 300) }, { status: 400 });
  }
}
