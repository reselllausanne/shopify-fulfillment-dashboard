import { NextRequest, NextResponse } from "next/server";
import { computeDailyMetrics } from "@/app/lib/metricsDaily";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const range = parseInt(new URL(req.url).searchParams.get("range") || "30");
    if (isNaN(range) || range < 1 || range > 365) {
      return NextResponse.json(
        { error: "Invalid range parameter. Must be between 1 and 365." },
        { status: 400 }
      );
    }
    const body = await computeDailyMetrics(range);
    return NextResponse.json(body);
  } catch (error: any) {
    console.error("[METRICS/DAILY] Error:", error);
    return NextResponse.json(
      { error: "Failed to fetch daily metrics", details: error.message },
      { status: 500 }
    );
  }
}
