import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { expandQueries, isQuiet, zurichDay } from "@/lib/vintedMonitor/core";
import { currentIntervalSec, getSettings, historyHours, maxPollsPerDay, quietHours, resaleCurrencyOf } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/** Everything the page needs besides the listings: the searches, the settings, how often it checks. */
export async function GET() {
  const [watches, settings, counts, intervalSec] = await Promise.all([
    prisma.vintedWatch.findMany({ orderBy: [{ category: { sort: "asc", nulls: "last" } }, { name: "asc" }] }),
    getSettings(),
    prisma.vintedHit.groupBy({ by: ["watchId"], where: { status: "NEW", listedAt: { gte: new Date(Date.now() - historyHours() * 3_600_000) } }, _count: { _all: true } }),
    currentIntervalSec(),
  ]);
  const byWatch = new Map(counts.map((c) => [c.watchId, c._count._all]));
  const used = settings.pollsDay === zurichDay(new Date()) ? settings.pollsToday : 0;
  return NextResponse.json({
    ok: true,
    watches: watches.map((w) => ({
      ...w,
      minPrice: w.minPrice === null ? null : Number(w.minPrice),
      maxPrice: w.maxPrice === null ? null : Number(w.maxPrice),
      resalePrice: w.resalePrice === null ? null : Number(w.resalePrice),
      minProfit: w.minProfit === null ? null : Number(w.minProfit),
      openHits: byWatch.get(w.id) ?? 0,
      variants: expandQueries(w.query),
    })),
    settings: {
      ntfyTopic: settings.ntfyTopic,
      resaleMarket: settings.resaleMarket,
      resaleCurrency: resaleCurrencyOf(settings),
      shippingEur: Number(settings.shippingEur),
      eurChfRate: settings.eurChfRate === null ? null : Number(settings.eurChfRate),
    },
    pace: { intervalSec, pollsToday: used, maxPollsPerDay: maxPollsPerDay(), quiet: isQuiet(new Date(), quietHours()), quietHours: quietHours(), historyHours: historyHours() },
  });
}
