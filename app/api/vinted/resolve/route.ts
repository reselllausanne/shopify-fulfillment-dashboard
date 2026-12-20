import { NextRequest, NextResponse } from "next/server";
import { suggestFrom } from "@/lib/vintedMonitor/input";
import { getSettings, resaleCurrencyOf } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/** A pasted link (Vinted listing, Vinted search, StockX product) or a few words → a search ready to confirm. */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { input?: unknown; stockx?: unknown };
    const settings = await getSettings();
    const suggestion = await suggestFrom(String(body.input ?? "").slice(0, 600), settings.resaleMarket, resaleCurrencyOf(settings), body.stockx === true);
    return NextResponse.json({ ok: true, suggestion });
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    const friendly = /pckt request failed \(404\)/.test(message) ? "Produit introuvable avec ce lien." : message.startsWith("pckt") ? "La recherche n'a pas répondu, réessaie." : message;
    return NextResponse.json({ ok: false, error: friendly.slice(0, 300) }, { status: 400 });
  }
}
