import { NextResponse } from "next/server";
import { getLastSyncReport, syncOrderBook } from "@/lib/orderbook/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Order book: read every channel now. Auth: proxy.ts (admin or logistics). */
export async function POST() {
  try {
    const report = await syncOrderBook({ force: true });
    return NextResponse.json({ ok: true, report }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[orderbook] sync:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "Le carnet n'a pas pu être relu : réessayer dans un instant." }, { status: 502 });
  }
}

/** The last pass of this server, for the screen's footer. */
export async function GET() {
  return NextResponse.json({ ok: true, report: getLastSyncReport() }, { headers: { "Cache-Control": "no-store" } });
}
