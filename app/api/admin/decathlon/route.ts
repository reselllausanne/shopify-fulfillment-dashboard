import { NextResponse } from "next/server";
import { readDecathlonStatus } from "@/decathlon/stock/status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Under /api/admin on purpose: /api/decathlon/* also answers partners, these are our own figures. */
export async function GET() {
  try {
    return NextResponse.json({ ok: true, status: await readDecathlonStatus() });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Erreur" }, { status: 500 });
  }
}
