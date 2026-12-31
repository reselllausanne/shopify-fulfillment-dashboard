import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { loadAssortmentErrorStatus } from "@/lib/galaxus/assortmentErrors";
import { readDecathlonStatus } from "@/decathlon/stock/status";
import { loadPortalStatus } from "@/lib/galaxus/portalDownload";
import { HALT_FILE, ON_FILE, STATUS_FILE, readJson } from "@/lib/stockxBuyer/ledger";
import type { RunFact, SystemFacts } from "./systems";

/**
 * The facts judgeSystems() reads, each from one cheap place: the buyer's files, the last run rows of the feed and
 * jobs, the heartbeat files the workers share through .data, the last order received. Every read is soft and
 * bounded: a missing file or table gives null for that system, the others still answer.
 */

const READ_BUDGET_MS = 4_000;

async function soft<T>(label: string, fallback: T, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      run(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("trop long")), READ_BUDGET_MS);
      }),
    ]);
  } catch (err) {
    console.warn(`[admin-systems] ${label}:`, err instanceof Error ? err.message.slice(0, 160) : err);
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const date = (v: unknown): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};
const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const q = <T = any>(sql: string, ...params: unknown[]) => prisma.$queryRawUnsafe(sql, ...params) as Promise<T[]>;

async function readBuyer(): Promise<SystemFacts["buyer"]> {
  const st = await readJson<Record<string, unknown>>(STATUS_FILE, {});
  const exists = (f: string) => fs.stat(f).then(() => true).catch(() => false);
  const [on, halted] = await Promise.all([exists(ON_FILE), fs.readFile(HALT_FILE, "utf8").then((s) => s.trim() || "halted").catch(() => null)]);
  return { on, halted, heartbeatAt: date(st.heartbeat), spentChf: num(st.spentChf), spendCapChf: num(st.spendCapChf) };
}

async function lastJobRun(jobName: string): Promise<RunFact> {
  const rows = await q<{ finishedAt: Date; success: boolean; errorMessage: string | null }>(
    `SELECT "finishedAt", "success", "errorMessage" FROM "GalaxusJobRun" WHERE "jobName" = $1 ORDER BY "startedAt" DESC LIMIT 1`,
    jobName
  );
  const r = rows[0];
  return r ? { at: new Date(r.finishedAt), success: Boolean(r.success), error: r.errorMessage } : null;
}

async function readMeta(id: string): Promise<SystemFacts["mirror"]> {
  const rows = await q<{ lastOkAt: Date | null; lastRunAt: Date | null; lastError: string | null }>(`SELECT "lastOkAt", "lastRunAt", "lastError" FROM "WarehouseChannelStockMeta" WHERE "id" = $1`, id);
  const r = rows[0];
  return r ? { lastOkAt: date(r.lastOkAt), lastRunAt: date(r.lastRunAt), lastError: r.lastError } : null;
}

async function mtime(file: string): Promise<Date | null | "missing"> {
  try {
    return (await fs.stat(file)).mtime;
  } catch {
    return "missing";
  }
}

export async function readSystemFacts(now = new Date()): Promise<SystemFacts> {
  const dataDir = path.join(process.cwd(), ".data");
  const [buyer, galaxusFeed, galaxusProductFileAt, errors, portal, mirror, catalog, galaxusPrices, decathlon, shopifyPrices, lastShopifyOrderAt, lastGalaxusOrderAt, tracking, shopifySync, dbMs, alertsAt] = await Promise.all([
    soft("buyer", null, readBuyer),
    soft<RunFact>("galaxus feed", null, async () => {
      const rows = await q<{ startedAt: Date; finishedAt: Date | null; success: boolean; errorMessage: string | null }>(
        `SELECT "startedAt", "finishedAt", "success", "errorMessage" FROM "GalaxusFeedRun" WHERE "scope" IN ('stock-price', 'stock', 'price') AND "finishedAt" IS NOT NULL ORDER BY "startedAt" DESC LIMIT 1`
      );
      const r = rows[0];
      return r ? { at: new Date(r.finishedAt ?? r.startedAt), success: Boolean(r.success), error: r.errorMessage } : null;
    }),
    soft<Date | null>("galaxus product file", null, async () => {
      const rows = await q<{ at: Date | null }>(`SELECT max("createdAt") AS at FROM "GalaxusExportManifest" WHERE "exportType" = 'master' AND "uploadStatus" = 'uploaded'`);
      return date(rows[0]?.at);
    }),
    soft<SystemFacts["galaxusErrors"]>("galaxus errors", null, async () => {
      const s = await loadAssortmentErrorStatus();
      if (!s.lastTryAt && !s.lastOkAt) return null;
      return { lastOkAt: date(s.lastOkAt), lastTryAt: date(s.lastTryAt), error: s.error, products: s.summary?.products ?? null, day: s.summary?.day ?? null };
    }),
    soft<SystemFacts["galaxusPortal"]>("galaxus portal", null, async () => {
      const s = await loadPortalStatus();
      if (!s.lastTryAt && !s.lastOkAt) return null;
      return { lastOkAt: date(s.lastOkAt), error: s.error, sessionExpired: Boolean(s.sessionExpired) };
    }),
    soft("mirror", null, () => readMeta("default")),
    soft("catalog", null, () => readMeta("galaxus-catalog")),
    soft("galaxus prices", null, () => readMeta("galaxus-prices")),
    soft<SystemFacts["decathlon"]>("decathlon", null, async () => {
      const d = await readDecathlonStatus();
      if (!d || d.mode === "off") return null;
      return { lastOkAt: date(d.lastOkAt), lastError: d.lastError, offers: d.offers, pairs: d.pairs, toLookAt: d.problems.length };
    }),
    soft<SystemFacts["shopifyPrices"]>("shopify prices", null, async () => {
      const file = process.env.SHOPIFY_BULK_FEED_STATE_PATH || path.join(dataDir, "shopify-bulk-feed.json");
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as { lastDriftAt?: string; lastResult?: string };
      return { lastDriftAt: date(raw.lastDriftAt), lastResult: raw.lastResult ?? null };
    }),
    soft<Date | null>("last shopify order", null, async () => date((await q<{ at: Date | null }>(`SELECT max("createdAt") AS at FROM "ShopifyOrder"`))[0]?.at)),
    soft<Date | null>("last galaxus order", null, async () => date((await q<{ at: Date | null }>(`SELECT max("createdAt") AS at FROM "GalaxusOrder"`))[0]?.at)),
    soft("tracking", null, () => lastJobRun("outbound-tracking")),
    soft("shopify sync", null, () => lastJobRun("ops-shopify-order-sync")),
    soft<number | null>("db", null, async () => {
      const t = Date.now();
      await q(`SELECT 1`);
      return Date.now() - t;
    }),
    soft<Date | null | "missing">("alerts", "missing", () => mtime(path.join(process.env.ALERTS_DIR || path.join(dataDir, "alerts"), "tick.heartbeat"))),
  ]);
  return { now, buyer, galaxusFeed, galaxusProductFileAt, galaxusErrors: errors, galaxusPortal: portal, mirror, catalog, galaxusPrices, decathlon, shopifyPrices, lastShopifyOrderAt, lastGalaxusOrderAt, tracking, shopifySync, dbMs, alertsAt };
}
