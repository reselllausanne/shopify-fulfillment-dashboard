import fs from "node:fs/promises";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import { inAlertHours } from "@/lib/orderbook/goatOrderAlert";
import { exactnessLine, exactnessMessage, type ShopExactness } from "./pages";

/**
 * Are we selling under our purchase price? Asked again and again, on real offers, by itself.
 *
 * The orders sold at a loss in November and December 2026 all came from prices that had stopped following StockX, and
 * the control that watched them (scripts/price-freshness-watchdog.ts, a server cron) was itself off from 12-07 on.
 * This one lives in the ops background worker, so a deploy or a reboot starts it again.
 *
 *   every 30 min   the StockX price stream and the Galaxus price file are alive
 *   every 3 h      a random sample of the offers on sale: Galaxus (what the last file says) and the shop (its live
 *                  prices), against today's StockX cost. Our own stock is left out: it has its own price.
 *                  Then whole pages of the shop, every size: right price, right stock (pages.ts).
 *
 *   on by default      PRICE_GUARD=0 stops it
 */
const TICK_MS = 30 * 60_000;
const SAMPLE_EVERY_MS = 3 * 3_600_000;
export const STREAM_MAX_AGE_MIN = 60;
export const FEED_MAX_AGE_MIN = 180;

export type Offer = { key: string; name: string; size: string | null; sell: number; cost: number; channel: "GALAXUS" | "SHOPIFY" };

/** What a sale leaves before the purchase, fees and shipping paid. */
export function netOf(o: Pick<Offer, "sell" | "channel">): number {
  return o.channel === "GALAXUS" ? o.sell * 0.977 - 1.6 : o.sell * 0.95 - 14.5;
}

export type SampleResult = { channel: Offer["channel"]; checked: number; under: Offer[] };

/** Pure: the offers sold under cost, worst first. 3 % of tolerance: a price moves between two files. */
export function underCost(channel: Offer["channel"], offers: readonly Offer[]): SampleResult {
  const under = offers.filter((o) => o.sell > 0 && o.cost > 0 && netOf(o) < o.cost * 0.97).sort((a, b) => netOf(a) / a.cost - netOf(b) / b.cost);
  return { channel, checked: offers.length, under };
}

/**
 * Pure: is it a defect or noise? In the shop a size can hold two StockX products (pages shared by two models), which
 * looks like a loss without being one: 3 of 1,492 on 2026-12-29. Galaxus: 0 of 15,808 the same day.
 */
export function isAlarming(r: SampleResult): boolean {
  if (r.checked < 100) return false;
  return r.channel === "GALAXUS" ? r.under.length >= 5 : r.under.length >= 8 && r.under.length / r.checked >= 0.015;
}

export function underCostMessage(results: readonly SampleResult[]): NtfyMessage {
  const lines = results.map((r) => {
    const where = r.channel === "GALAXUS" ? "Galaxus" : "Boutique";
    const ex = r.under.slice(0, 3).map((o) => `• ${o.name.slice(0, 44)}${o.size ? ` ${o.size}` : ""} : en vente ${Math.round(o.sell)}, achat ${Math.round(o.cost)}`);
    return [`${where} : ${r.under.length} offres sous le prix d'achat sur ${r.checked} contrôlées.`, ...ex].join("\n");
  });
  return { title: "Des prix de vente sont trop bas", message: lines.join("\n"), priority: "high", tags: ["chart_with_downwards_trend"], dedupeKey: "price-guard:under", dedupeTtlMs: 12 * 3_600_000 };
}

/** Pure: what stopped, or null. */
export function staleMessage(f: { streamAgeMin: number | null; feedAgeMin: number | null }): NtfyMessage | null {
  const age = (m: number | null) => (m == null ? "un moment inconnu" : m >= 120 ? `${Math.round(m / 60)} h` : `${Math.round(m)} min`);
  const lines: string[] = [];
  if (f.streamAgeMin == null || f.streamAgeMin > STREAM_MAX_AGE_MIN) lines.push(`Prix StockX plus relus depuis ${age(f.streamAgeMin)}.`);
  if (f.feedAgeMin == null || f.feedAgeMin > FEED_MAX_AGE_MIN) lines.push(`Prix plus envoyés à Galaxus depuis ${age(f.feedAgeMin)}.`);
  if (!lines.length) return null;
  return { title: "Prix figés : risque de vente à perte", message: lines.join("\n"), priority: "high", tags: ["snail"], dedupeKey: "price-guard:stale", dedupeTtlMs: 6 * 3_600_000 };
}

export type GuardDeps = {
  freshness: () => Promise<{ streamAgeMin: number | null; feedAgeMin: number | null }>;
  galaxus: () => Promise<Offer[]>;
  shop: () => Promise<Offer[]>;
  pages: () => Promise<ShopExactness>;
  notify: (m: NtfyMessage) => Promise<boolean>;
  log: (msg: string, data?: unknown) => void;
};

export async function runPriceGuard(deps: GuardDeps, sample: boolean): Promise<void> {
  const stale = staleMessage(await deps.freshness());
  if (stale) {
    deps.log("stale", stale.message);
    await deps.notify(stale);
  }
  if (!sample) return;
  // One channel that cannot be read must not hide the other.
  const read = async (channel: Offer["channel"], load: () => Promise<Offer[]>) => {
    try {
      return underCost(channel, await load());
    } catch (err) {
      deps.log(`${channel} sample failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      return null;
    }
  };
  const results = [await read("GALAXUS", deps.galaxus), await read("SHOPIFY", deps.shop)].filter((r): r is SampleResult => Boolean(r));
  deps.log("sample", results.map((r) => `${r.channel} ${r.under.length}/${r.checked}`).join(", "));
  const bad = results.filter(isAlarming);
  if (bad.length) await deps.notify(underCostMessage(bad));
  try {
    const exact = await deps.pages();
    deps.log("pages", exactnessLine(exact));
    const wrong = exactnessMessage(exact);
    if (wrong) {
      deps.log("pages, examples", exact.faults.filter((f) => f.kind !== "missing").slice(0, 12));
      await deps.notify(wrong);
    }
  } catch (err) {
    deps.log(`pages failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
  }
}

const ageMin = (at: Date | string | null | undefined): number | null => {
  const t = at ? new Date(at).getTime() : NaN;
  return Number.isFinite(t) ? (Date.now() - t) / 60_000 : null;
};

export function livePriceGuardDeps(): GuardDeps {
  return {
    freshness: async () => {
      const { prisma } = await import("@/app/lib/prisma");
      const [cp, feed] = await Promise.all([
        fs.readFile(process.env.PCKT_CHECKPOINT_PATH ?? ".data/pckt-changes.json", "utf8").then((s) => JSON.parse(s) as { lastOkAt?: string | null }, () => null),
        prisma.galaxusFeedRun.findFirst({ where: { success: true, scope: { in: ["stock-price", "stock", "full"] } }, orderBy: { finishedAt: "desc" }, select: { finishedAt: true } }),
      ]);
      return { streamAgeMin: ageMin(cp?.lastOkAt), feedAgeMin: ageMin(feed?.finishedAt) };
    },
    galaxus: async () => (await import("./samples")).galaxusSample(),
    shop: async () => (await import("./samples")).shopSample(),
    pages: async () => (await import("./pageSamples")).shopExactness(),
    notify: async (m) => (await import("@/lib/notify/ntfy")).notifyNtfy(m),
    log: (msg, data) => console.info(`[price-guard] ${msg}`, data ?? ""),
  };
}

export function startPriceGuardLoop(): void {
  if (["0", "off", "false", "no"].includes(String(process.env.PRICE_GUARD ?? "").trim().toLowerCase())) {
    console.info("[price-guard] off (PRICE_GUARD=0)");
    return;
  }
  const deps = livePriceGuardDeps();
  let lastSampleAt = 0;
  const tick = async () => {
    try {
      if (inAlertHours(new Date())) {
        const sample = Date.now() - lastSampleAt >= SAMPLE_EVERY_MS;
        if (sample) lastSampleAt = Date.now();
        await runPriceGuard(deps, sample);
      }
    } catch (err) {
      console.error("[price-guard] pass failed", err instanceof Error ? err.message : err);
    } finally {
      setTimeout(() => void tick(), TICK_MS).unref?.();
    }
  };
  console.info("[price-guard] loop start");
  setTimeout(() => void tick(), 10 * 60_000).unref?.();
}
