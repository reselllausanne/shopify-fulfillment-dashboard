import { NextResponse } from "next/server";
import { refreshStale } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/** Called when the page opens or is reloaded: searches not checked in the last 3 minutes are checked now. */
export async function POST() {
  const started = await refreshStale();
  return NextResponse.json({ ok: true, started });
}
