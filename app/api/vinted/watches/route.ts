import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { cleanWatchInput, stockxLinkData } from "@/lib/vintedMonitor/input";
import { getSettings, pollWatch } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";
const MAX_WATCHES = 40;

/** Create a search and run it once at once, so the first listings show without waiting for the loop. */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const input = cleanWatchInput(body);
    if (!input.query) return NextResponse.json({ ok: false, error: "Écris ce que tu cherches." }, { status: 400 });
    if ((await prisma.vintedWatch.count()) >= MAX_WATCHES) {
      return NextResponse.json({ ok: false, error: `Maximum ${MAX_WATCHES} recherches : supprime-en une d'abord.` }, { status: 400 });
    }
    const settings = await getSettings();
    const { stockxId, stockxSlug, stockxTitle, stockxSku, stockxImage, ...rest } = input;
    let link = {};
    if (rest.resaleMode === "STOCKX") {
      const key = stockxId || stockxSlug;
      if (!key) return NextResponse.json({ ok: false, error: "Choisis le produit StockX de référence." }, { status: 400 });
      link = await stockxLinkData(key, settings.resaleMarket);
    } else {
      void stockxTitle;
      void stockxSku;
      void stockxImage;
    }
    if (rest.resaleMode === "MANUAL" && !rest.resalePrice) {
      return NextResponse.json({ ok: false, error: "Indique ton prix de revente." }, { status: 400 });
    }
    const watch = await prisma.vintedWatch.create({
      data: { ...rest, ...link, name: rest.name || rest.query, query: rest.query! } as never,
    });
    const first = await pollWatch(watch.id);
    return NextResponse.json({ ok: true, id: watch.id, first });
  } catch (err) {
    return NextResponse.json({ ok: false, error: String((err as Error)?.message ?? err).slice(0, 300) }, { status: 400 });
  }
}
