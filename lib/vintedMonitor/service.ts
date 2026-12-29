/**
 * Vinted monitor — database and network side: settings, EUR→CHF rate, StockX reference prices, one poll of one
 * watch (pckt Vinted search, newest first), the phone push (ntfy) and the loop started by the ops background worker.
 *
 *   VINTED_MONITOR=0                    switches the loop off (on by default; it does nothing without a watch)
 *   VINTED_MONITOR_INTERVAL_MIN         each search is checked every N minutes (default 10)
 *   VINTED_MONITOR_MAX_POLLS_PER_DAY    safety cap on Vinted searches per day, all watches together (default 4000,
 *                                       0.8 pckt credit each). Past it the interval stretches. Her 15 lines (23
 *                                       Vinted searches) every 10 min over 18 h ≈ 2 500 calls ≈ 2 000 credits.
 *   VINTED_PAGE_URL                     link of the notifications that group several listings (default <NEXT_PUBLIC_BASE_URL>/vinted)
 *   VINTED_PUSH_EVERY_MIN               one phone message at most every N minutes, all searches together (default 10)
 *   VINTED_MONITOR_MIN_INTERVAL_SEC     fastest polling of one watch (default 120)
 *   VINTED_MONITOR_QUIET_HOURS          "1-7" (default): nothing is checked from 01:00 to 07:00, Paris time; "off" = never
 *   VINTED_HISTORY_HOURS                how far back a new search looks, and how old a listing can be to show (default 72)
 *   VINTED_EUR_CHF                      fallback rate when the ECB rate cannot be fetched (default 0.94)
 */
import { randomBytes } from "node:crypto";
import type { Prisma, VintedHit, VintedMonitorSettings, VintedWatch } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { pcktClient } from "@/pckt/client";
import { pcktCurrencyForMarket } from "@/pckt/config";
import { foreignLanguage } from "./language";
import {
  addClockSample,
  estimate,
  estimateListedAt,
  expandQueries,
  isQuiet,
  isWorthIt,
  matchModeOf,
  parseQuietHours,
  quietLength,
  parseSearchItem,
  pollIntervalSec,
  refPricesFromStockx,
  refusal,
  ringBody,
  ringsPhone,
  ringTitle,
  vintedMarketRef,
  vintedCheckoutUrl,
  vintedItemUrl,
  zurichDay,
  type IdClock,
  type RingHit,
  type RefPrices,
  type VintedListing,
} from "./core";

const REF_MAX_AGE_MS = 6 * 3_600_000;
const FX_MAX_AGE_MS = 24 * 3_600_000;

export function maxPollsPerDay(): number {
  const n = Number(process.env.VINTED_MONITOR_MAX_POLLS_PER_DAY ?? 4000);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 4000;
}

export function minIntervalSec(): number {
  const n = Number(process.env.VINTED_MONITOR_MIN_INTERVAL_SEC ?? 120);
  return Number.isFinite(n) && n >= 30 ? Math.floor(n) : 120;
}

export function historyHours(): number {
  const n = Number(process.env.VINTED_HISTORY_HOURS ?? 72);
  return Number.isFinite(n) && n >= 6 && n <= 240 ? n : 72;
}

/** A new search reads at most this many pages (50 listings each) per variant to fill its history. */
const BACKFILL_MAX_PAGES = 20;

export function quietHours(): { from: number; to: number } | null {
  const raw = String(process.env.VINTED_MONITOR_QUIET_HOURS ?? "1-7").trim();
  return parseQuietHours(raw);
}

/** Vinted calls one round of all enabled watches costs: one per variant of each search. */
export async function activeQueryCount(): Promise<number> {
  const rows = await prisma.vintedWatch.findMany({ where: { enabled: true }, select: { query: true } });
  return rows.reduce((n, r) => n + Math.max(1, expandQueries(r.query).length), 0);
}

/** Seconds between two checks of one watch, for the page and the loop. */
export function baseIntervalSec(): number {
  const n = Number(process.env.VINTED_MONITOR_INTERVAL_MIN ?? 10);
  return Math.round((Number.isFinite(n) && n >= 2 ? n : 10) * 60);
}

/** Every VINTED_MONITOR_INTERVAL_MIN, longer only when the daily safety cap would be passed. */
export async function currentIntervalSec(): Promise<number> {
  const budget = pollIntervalSec(await activeQueryCount(), maxPollsPerDay(), minIntervalSec(), 24 - quietLength(quietHours()));
  return Math.max(baseIntervalSec(), budget);
}

function pageUrl(): string {
  const explicit = String(process.env.VINTED_PAGE_URL ?? "").trim();
  if (explicit) return explicit;
  const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "https://solution.resell-lausanne.ch").trim().replace(/\/$/, "");
  return `${base}/vinted`;
}

/** The settings row; created with a private notification topic, so notifications work as soon as the phone subscribes. */
export async function getSettings(): Promise<VintedMonitorSettings> {
  return prisma.vintedMonitorSettings.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", ntfyTopic: `vinted-${randomBytes(9).toString("base64url")}` },
  });
}

export function resaleCurrencyOf(settings: Pick<VintedMonitorSettings, "resaleMarket">): string {
  return pcktCurrencyForMarket(settings.resaleMarket || "FR");
}

/** EUR → CHF, ECB rate refreshed once a day; the last known rate, then the env fallback, when the fetch fails. */
export async function eurChfRate(settings: VintedMonitorSettings): Promise<number> {
  const known = settings.eurChfRate ? Number(settings.eurChfRate) : null;
  if (known && settings.eurChfAt && Date.now() - settings.eurChfAt.getTime() < FX_MAX_AGE_MS) return known;
  try {
    const res = await fetch("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=CHF", { signal: AbortSignal.timeout(8000) });
    const j = (await res.json()) as { rates?: { CHF?: number } };
    const rate = Number(j?.rates?.CHF);
    if (res.ok && Number.isFinite(rate) && rate > 0.5 && rate < 2) {
      await prisma.vintedMonitorSettings.update({ where: { id: "default" }, data: { eurChfRate: rate, eurChfAt: new Date() } });
      return rate;
    }
  } catch {
    // fall through
  }
  if (known) return known;
  const env = Number(process.env.VINTED_EUR_CHF ?? 0.94);
  return Number.isFinite(env) && env > 0 ? env : 0.94;
}

/** Listing currency (EUR) → resale currency. */
export async function eurToResale(settings: VintedMonitorSettings): Promise<number> {
  return resaleCurrencyOf(settings) === "CHF" ? eurChfRate(settings) : 1;
}

export function refPricesOf(watch: Pick<VintedWatch, "refPrices">): RefPrices | null {
  const r = watch.refPrices as unknown as RefPrices | null;
  return r && typeof r === "object" && r.bySize && typeof r.bySize === "object" ? r : null;
}

/** StockX prices of the linked product for the resale market (pckt cached catalog, 0.4 credit). */
export async function fetchRefPrices(stockxIdOrSlug: string, market: string): Promise<{ ref: RefPrices; product: { id: string; slug: string; title: string; sku: string; image_url?: string } }> {
  const product = await pcktClient().getCatalogProduct(stockxIdOrSlug, market);
  const ref = refPricesFromStockx(product, market, pcktCurrencyForMarket(market), new Date());
  return { ref, product };
}

async function freshRefPrices(watch: VintedWatch, settings: VintedMonitorSettings): Promise<RefPrices | null> {
  if (watch.resaleMode !== "STOCKX") return null;
  const current = refPricesOf(watch);
  const market = settings.resaleMarket || "FR";
  const fresh = current && current.market === market && Date.now() - new Date(current.fetchedAt).getTime() < REF_MAX_AGE_MS;
  if (fresh) return current;
  const key = watch.stockxId || watch.stockxSlug;
  if (!key) return current;
  try {
    const { ref } = await fetchRefPrices(key, market);
    await prisma.vintedWatch.update({ where: { id: watch.id }, data: { refPrices: ref as unknown as Prisma.InputJsonValue } });
    return ref;
  } catch (err) {
    console.warn("[vinted-monitor] reference prices not refreshed", { watch: watch.name, error: (err as Error)?.message });
    return current;
  }
}

function rulesOf(watch: VintedWatch) {
  return {
    query: watch.query,
    matchMode: matchModeOf(watch.matchMode),
    excludeWords: watch.excludeWords,
    sizes: watch.sizes,
    conditions: watch.conditions,
    minPrice: watch.minPrice === null ? null : Number(watch.minPrice),
    maxPrice: watch.maxPrice === null ? null : Number(watch.maxPrice),
  };
}

function biggerId(a: string | null, b: string): boolean {
  if (!a) return true;
  try {
    return BigInt(b) > BigInt(a);
  } catch {
    return true;
  }
}

async function pushHit(topic: string, watch: VintedWatch, h: VintedHit): Promise<boolean> {
  try {
    const l = { ...h, totalPrice: Number(h.totalPrice) };
    const profit = h.profit === null ? null : Number(h.profit);
    const currency = h.refCurrency;
    const buy = vintedCheckoutUrl(watch.region, l.itemId);
    const see = vintedItemUrl(watch.region, l.path);
    const gain = profit !== null && currency ? ` · +${Math.round(profit)} ${currency === "EUR" ? "€" : currency}` : "";
    const headers: Record<string, string> = {
      Title: utf8Header(`${l.totalPrice.toFixed(2).replace(".", ",")} €${gain} · ${watch.name}`),
      Click: see,
      Tags: "shopping_bags",
      Actions: `view, Acheter, ${buy}; view, Voir, ${see}`,
    };
    if (l.photoUrl) headers.Attach = l.photoUrl;
    const body = [l.title, [l.brand, l.sizeLabel, l.conditionLabel].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: "POST", headers, body, signal: AbortSignal.timeout(8000) });
    return res.ok;
  } catch {
    return false;
  }
}

function utf8Header(text: string): string {
  // HTTP headers are latin-1 only: ntfy reads RFC 2047 for anything else.
  return `=?UTF-8?B?${Buffer.from(text.slice(0, 120)).toString("base64")}?=`;
}

/** Several new listings at once: one notification that opens the page, instead of a burst. */
async function pushSummary(topic: string, listings: RingHit[]): Promise<boolean> {
  try {
    const headers: Record<string, string> = {
      Title: utf8Header(ringTitle(listings)),
      Click: pageUrl(),
      Tags: "shopping_bags",
      Actions: `view, Voir, ${pageUrl()}`,
    };
    const photo = listings.find((l) => l.photoUrl)?.photoUrl;
    if (photo) headers.Attach = photo;
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: "POST", headers, body: ringBody(listings), signal: AbortSignal.timeout(8000) });
    if (!res.ok) console.warn("[vinted-monitor] push refused", res.status);
    return res.ok;
  } catch {
    return false;
  }
}

/** Minutes between two phone messages, all searches together. */
export function pushEveryMin(): number {
  const n = Number(process.env.VINTED_PUSH_EVERY_MIN ?? 10);
  return Number.isFinite(n) && n >= 5 && n <= 240 ? n : 10;
}

let nextPushAt = 0;

/**
 * The phone message of the monitor: everything new since the last one, in one message, every 10 minutes at most.
 * ntfy.sh takes 250 messages a day from this server, shared with the alerts of the business. One message per listing
 * used them all between 18:12 and 19:40 UTC every day until 2026-12-28: she got nothing the rest of the day, and Théo's
 * alerts (Aubonne, orders not bought) were refused. Grouped, it is about 100 a day and covers the whole day.
 */
export async function flushPushes(now = new Date()): Promise<number> {
  if (now.getTime() < nextPushAt) return 0;
  const settings = await getSettings();
  if (!settings.ntfyTopic) return 0;
  const rows = await prisma.vintedHit.findMany({
    where: { notifiedAt: null, status: "NEW", firstSeenAt: { gte: new Date(now.getTime() - 2 * 3_600_000) }, watch: { notify: true, enabled: true } },
    include: { watch: true },
    orderBy: { firstSeenAt: "desc" },
    take: 500,
  });
  const ring = rows.filter((h) => ringsPhone(h.listedAt, h.firstSeenAt, h.watch.createdAt));
  if (!ring.length) return 0;
  nextPushAt = now.getTime() + pushEveryMin() * 60_000;
  const one = ring.length === 1 ? ring[0]! : null;
  const sent = one ? await pushHit(settings.ntfyTopic, one.watch, one) : await pushSummary(settings.ntfyTopic, ring.map((h) => ({ title: h.title, totalPrice: Number(h.totalPrice), photoUrl: h.photoUrl, watchName: h.watch.name })));
  if (!sent) return 0;
  await prisma.vintedHit.updateMany({ where: { id: { in: ring.map((h) => h.id) } }, data: { notifiedAt: now } });
  return ring.length;
}

export type PollResult = { ok: boolean; seen: number; kept: number; fresh: number; error?: string };

/**
 * One Vinted search for one watch. Listings that pass the filters (and the profit, when the watch has a price
 * reference) are stored once. Only listings newer than the last poll ring the phone; the very first poll rings nothing.
 */
export async function pollWatch(watchId: string): Promise<PollResult> {
  const watch = await prisma.vintedWatch.findUnique({ where: { id: watchId } });
  if (!watch) return { ok: false, seen: 0, kept: 0, fresh: 0, error: "recherche introuvable" };
  const now = new Date();
  try {
    const settings = await countPoll(now);
    const [stockxRef, rate] = await Promise.all([freshRefPrices(watch, settings), eurToResale(settings)]);
    const firstPoll = watch.lastItemId === null;
    const variants = expandQueries(watch.query);
    if (variants.length === 0) variants.push(watch.query);
    let clock = (settings.idClock as unknown as IdClock | null) ?? null;
    const horizon = now.getTime() - historyHours() * 3_600_000;
    const byId = new Map<string, VintedListing>();
    let first = true;
    for (const q of variants) {
      // First check of a search: go back page after page until the listings are older than the history asked
      // (Vinted stops at 20 pages). Afterwards: one page, two when the first one is entirely new.
      const maxPages = firstPoll ? BACKFILL_MAX_PAGES : 2;
      for (let page = 1; page <= maxPages; page += 1) {
        if (!first) await countPoll(now);
        first = false;
        const res = await pcktClient().searchVinted(q, { region: watch.region, language: "FR", perPage: 50, page });
        const rows = (res.items ?? []).map(parseSearchItem).filter((l): l is VintedListing => l !== null);
        for (const l of rows) if (!byId.has(l.itemId)) byId.set(l.itemId, l);
        const organic = rows.filter((l) => !l.promoted);
        if (page === 1 && organic.length > 0) {
          const top = organic.reduce((m, l) => (biggerId(m, l.itemId) ? l.itemId : m), organic[0]!.itemId);
          clock = addClockSample(clock, now.getTime(), top);
        }
        if (rows.length < 40) break;
        if (firstPoll) {
          // Median of the page rather than its oldest: "newest first" still mixes in a few old, bumped listings.
          const ages = organic.map((l) => estimateListedAt(l.itemId, clock, now).getTime()).sort((x, y) => x - y);
          if (ages.length === 0 || ages[Math.floor(ages.length / 2)]! < horizon) break;
          continue;
        }
        // A full page of listings all newer than the last check: more came out in between, read one page further.
        const allNew = organic.length > 0 && organic.every((l) => biggerId(watch.lastItemId, l.itemId));
        if (!allNew) break;
      }
    }
    await prisma.vintedMonitorSettings.update({ where: { id: "default" }, data: { idClock: clock as unknown as Prisma.InputJsonValue } });
    const listings = Array.from(byId.values());
    const rules = rulesOf(watch);
    let refPrices = stockxRef;
    if (watch.resaleMode === "VINTED") {
      // Usual price of this search on Vinted: the comparable listings are the ones passing her filters, whatever their price.
      const anyPrice = { ...rules, minPrice: null, maxPrice: null };
      let comparable = listings.filter((l) => !refusal(l, anyPrice));
      if (firstPoll) {
        // The newest 50 alone are a thin sample: add once the 50 Vinted ranks first for these words.
        await countPoll(now);
        const more = await pcktClient().searchVinted(variants[0] ?? watch.query, { region: watch.region, language: "FR", perPage: 50, sort: "VINTED_SORT_RELEVANCE" });
        comparable = comparable.concat((more.items ?? []).map(parseSearchItem).filter((l): l is VintedListing => l !== null && !refusal(l, anyPrice)));
      }
      refPrices = vintedMarketRef(refPricesOf(watch), comparable, listings[0]?.currency ?? "EUR", now);
      await prisma.vintedWatch.update({ where: { id: watch.id }, data: { refPrices: refPrices as unknown as Prisma.InputJsonValue } });
    }
    const resale = {
      resaleMode: watch.resaleMode,
      resalePrice: watch.resalePrice === null ? null : Number(watch.resalePrice),
      resalePercent: watch.resalePercent,
      minProfit: watch.minProfit === null ? null : Number(watch.minProfit),
      refPrices,
    };
    const ctx = { resaleCurrency: resaleCurrencyOf(settings), eurToResale: rate, shippingEur: Number(settings.shippingEur) };
    let top = watch.lastItemId;
    const kept: Array<{ l: VintedListing; est: ReturnType<typeof estimate>; isNew: boolean; listedAt: Date }> = [];
    for (const l of listings) {
      const isNew = !firstPoll && biggerId(watch.lastItemId, l.itemId);
      if (!l.promoted && biggerId(top, l.itemId)) top = l.itemId;
      // Older than the history she wants (promoted old listings, bumped ones): not shown.
      const listedAt = estimateListedAt(l.itemId, clock, now);
      if (listedAt.getTime() < horizon) continue;
      if (refusal(l, rules)) continue;
      const est = estimate(l, resale, ctx);
      if (!isWorthIt(est, resale)) continue;
      kept.push({ l, est, isNew, listedAt });
    }
    const known = kept.length
      ? new Set((await prisma.vintedHit.findMany({ where: { watchId: watch.id, itemId: { in: kept.map((k) => k.l.itemId) } }, select: { itemId: true } })).map((h) => h.itemId))
      : new Set<string>();
    const toCreate = kept.filter((k) => !known.has(k.l.itemId));
    // Stored here, told by flushPushes: a concurrent check of the same search (page reload + loop) stores nothing twice.
    const inserted = toCreate.length
      ? await prisma.vintedHit.createManyAndReturn({
          data: toCreate.map((k) => ({
            watchId: watch.id,
            itemId: k.l.itemId,
            title: k.l.title.slice(0, 300),
            brand: k.l.brand,
            sizeLabel: k.l.sizeLabel,
            conditionLabel: k.l.conditionLabel,
            conditionCode: k.l.conditionCode,
            price: k.l.price,
            totalPrice: k.l.totalPrice,
            currency: k.l.currency,
            photoUrl: k.l.photoUrl,
            path: k.l.path,
            region: watch.region,
            sellerLogin: k.l.sellerLogin,
            sellerBusiness: k.l.sellerBusiness,
            refPrice: k.est.refPrice,
            refCurrency: k.est.refCurrency,
            refBySize: k.est.refBySize,
            profit: k.est.profit,
            listedAt: k.listedAt,
          })),
          skipDuplicates: true,
          select: { id: true, itemId: true },
        })
      : [];
    await prisma.vintedWatch.update({
      where: { id: watch.id },
      data: { lastItemId: top, lastPolledAt: now, lastOkAt: now, lastError: null, pollCount: { increment: 1 } },
    });
    return { ok: true, seen: listings.length, kept: kept.length, fresh: inserted.length };
  } catch (err) {
    const message = String((err as Error)?.message ?? err).slice(0, 300);
    await prisma.vintedWatch.update({ where: { id: watch.id }, data: { lastPolledAt: now, lastError: message } }).catch(() => undefined);
    return { ok: false, seen: 0, kept: 0, fresh: 0, error: message };
  }
}

/** Counts one Vinted search on today's counter (Europe/Zurich day) and returns the settings. */
async function countPoll(now: Date): Promise<VintedMonitorSettings> {
  const settings = await getSettings();
  const day = zurichDay(now);
  return prisma.vintedMonitorSettings.update({
    where: { id: "default" },
    data: settings.pollsDay === day ? { pollsToday: { increment: 1 } } : { pollsDay: day, pollsToday: 1 },
  });
}

export async function pollsLeftToday(now = new Date()): Promise<number> {
  const s = await getSettings();
  const used = s.pollsDay === zurichDay(now) ? s.pollsToday : 0;
  return Math.max(0, maxPollsPerDay() - used);
}

/** The enabled watch polled longest ago, when its turn has come. Nothing during the quiet hours. */
export async function pollDueWatch(now = new Date()): Promise<{ polled: string | null; result?: PollResult; intervalSec: number }> {
  const intervalSec = await currentIntervalSec();
  if (isQuiet(now, quietHours())) return { polled: null, intervalSec };
  if ((await pollsLeftToday(now)) <= 0) return { polled: null, intervalSec };
  const due = await prisma.vintedWatch.findFirst({
    where: { enabled: true, OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: new Date(now.getTime() - intervalSec * 1000) } }] },
    orderBy: [{ lastPolledAt: { sort: "asc", nulls: "first" } }],
    select: { id: true, name: true },
  });
  if (!due) return { polled: null, intervalSec };
  const result = await pollWatch(due.id);
  return { polled: due.name, result, intervalSec };
}

async function tablesExist(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('public."VintedWatch"') IS NOT NULL AND to_regclass('public."VintedHit"') IS NOT NULL AND to_regclass('public."VintedMonitorSettings"') IS NOT NULL AS ok`;
  return rows[0]?.ok === true;
}

let started = false;

/** Started by the ops background worker: every 15 s, poll the watch whose turn it is (one at a time). */
/**
 * Once per start: listings stored before a rule existed (foreign titles, 12-23) leave the feed. Only those she did not
 * keep or buy; the same rule then refuses them at every poll.
 */
async function sweepForeignHits(): Promise<void> {
  const watches = await prisma.vintedWatch.findMany({ select: { id: true, query: true } });
  const queryOf = new Map(watches.map((w) => [w.id, w.query]));
  const rows = await prisma.vintedHit.findMany({ where: { status: { in: ["NEW", "HIDDEN"] } }, select: { id: true, watchId: true, title: true, brand: true } });
  const ids = rows.filter((h) => foreignLanguage(h.title, [h.brand ?? "", queryOf.get(h.watchId) ?? ""])).map((h) => h.id);
  for (let i = 0; i < ids.length; i += 1000) await prisma.vintedHit.deleteMany({ where: { id: { in: ids.slice(i, i + 1000) } } });
  if (ids.length) console.info("[vinted-monitor] foreign listings removed", { count: ids.length, of: rows.length });
}

export function startVintedMonitorLoop(): void {
  if (started) return;
  if (String(process.env.VINTED_MONITOR ?? "1").trim() === "0") {
    console.info("[vinted-monitor] off (VINTED_MONITOR=0)");
    return;
  }
  if (!String(process.env.PCKT_API_KEY ?? "").trim()) {
    console.info("[vinted-monitor] off (no PCKT_API_KEY)");
    return;
  }
  started = true;
  let ready = false;
  let swept = false;
  const tick = async () => {
    let next = 15_000;
    try {
      if (!ready) ready = await tablesExist();
      if (!ready) {
        console.warn("[vinted-monitor] tables absent: run the vinted_monitor migration; retry in 10 min");
        next = 10 * 60_000;
      } else {
        if (!swept) {
          swept = true;
          await sweepForeignHits().catch((err) => console.warn("[vinted-monitor] sweep failed", String((err as Error)?.message ?? err)));
        }
        // Several watches can be due at once (after a restart): take up to 5 in a row, then breathe.
        for (let i = 0; i < 5; i += 1) {
          const r = await pollDueWatch();
          if (!r.polled) break;
          if (r.result && (!r.result.ok || r.result.fresh > 0)) {
            console.info("[vinted-monitor] poll", { watch: r.polled, ...r.result });
          }
        }
        const told = await flushPushes().catch((err) => {
          console.warn("[vinted-monitor] push failed", String((err as Error)?.message ?? err));
          return 0;
        });
        if (told) console.info("[vinted-monitor] told the phone", { listings: told });
        // Listings she neither kept nor bought leave once past the history (a day of margin).
        if (Math.random() < 0.01) {
          await prisma.vintedHit.deleteMany({ where: { status: { in: ["NEW", "HIDDEN"] }, listedAt: { lt: new Date(Date.now() - (historyHours() + 24) * 3_600_000) } } });
        }
      }
    } catch (err) {
      console.warn("[vinted-monitor] tick failed", (err as Error)?.message ?? err);
      next = 60_000;
    }
    setTimeout(tick, next).unref?.();
  };
  setTimeout(tick, 20_000).unref?.();
  console.info("[vinted-monitor] loop started", { maxPollsPerDay: maxPollsPerDay(), minIntervalSec: minIntervalSec() });
}

export type HitView = Omit<VintedHit, "price" | "totalPrice" | "refPrice" | "profit"> & {
  price: number;
  totalPrice: number;
  refPrice: number | null;
  profit: number | null;
  itemUrl: string;
  checkoutUrl: string;
  watchName: string;
  category: string | null;
};

export function hitView(h: VintedHit & { watch: { name: string; category: string | null } }): HitView {
  const { watch, ...rest } = h;
  return {
    ...rest,
    price: Number(h.price),
    totalPrice: Number(h.totalPrice),
    refPrice: h.refPrice === null ? null : Number(h.refPrice),
    profit: h.profit === null ? null : Number(h.profit),
    itemUrl: vintedItemUrl(h.region, h.path),
    checkoutUrl: vintedCheckoutUrl(h.region, h.itemId),
    watchName: watch.name,
    category: watch.category,
  };
}

let refreshing = false;

/**
 * She opened or reloaded the page: check now the enabled searches not checked in the last 3 minutes, one after the
 * other, in the background. Marked first so the loop does not take the same ones meanwhile. Returns how many.
 */
export async function refreshStale(now = new Date()): Promise<number> {
  if (refreshing) return 0;
  // Also at night: the quiet hours only stop the automatic checks.
  if ((await pollsLeftToday(now)) <= 0) return 0;
  const stale = await prisma.vintedWatch.findMany({
    where: { enabled: true, OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: new Date(now.getTime() - 3 * 60_000) } }] },
    select: { id: true },
    orderBy: [{ lastPolledAt: { sort: "asc", nulls: "first" } }],
  });
  if (stale.length === 0) return 0;
  await prisma.vintedWatch.updateMany({ where: { id: { in: stale.map((w) => w.id) } }, data: { lastPolledAt: now } });
  refreshing = true;
  void (async () => {
    try {
      for (const w of stale) await pollWatch(w.id).catch(() => undefined);
    } finally {
      refreshing = false;
    }
  })();
  return stale.length;
}
