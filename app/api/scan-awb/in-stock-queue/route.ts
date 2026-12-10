import { NextResponse } from "next/server";
import { listInStockShipQueue } from "@/lib/scanInStockQueue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
let inFlight: ReturnType<typeof listInStockShipQueue> | undefined;

/**
 * Open ship-from-me units that still sit in warehouse / magasin stock.
 * Powers the /scan right-rail panel.
 */
export async function GET(request: Request) {
  try {
    const fresh = new URL(request.url).searchParams.get("afterShip") === "1";
    if (fresh || !inFlight) {
      const request = listInStockShipQueue().finally(() => {
        if (inFlight === request) inFlight = undefined;
      });
      inFlight = request;
    }
    const items = await inFlight;
    return NextResponse.json({
      ok: true,
      count: items.length,
      items,
      fetchedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("[SCAN][in-stock-queue]", error);
    return NextResponse.json(
      { ok: false, error: error?.message ?? "Failed to load in-stock queue" },
      { status: 500 }
    );
  }
}
