import { prisma } from "@/app/lib/prisma";
import { randomUUID } from "crypto";
import {
  galaxusFeedExecutorMayRunFeeds,
  galaxusFeedPushBlocked,
} from "@/galaxus/feedExecutor";
import { withAdvisoryXactLock } from "@/galaxus/jobs/advisoryLock";
import { GALAXUS_FEED_UPLOADS_DISABLED } from "@/galaxus/config";
import { runFeedUpload } from "@/galaxus/ops/runFeedUpload";
import {
  notifyGalaxusFeedCrashLoop,
  notifyGalaxusFeedFailure,
  notifyGalaxusFeedStale,
  notifyGalaxusMasterSpecsFeedStale,
} from "@/galaxus/ops/feedFailureAlert";
import { conflictingDataFeedScopes, recoveryTriggerSource } from "@/galaxus/ops/feedRecovery";
import type { FeedScope, FeedTriggerSource } from "./types";

/** How many crash-recovery requeues per scope inside the window before hard-stop + Slack. */
function crashRequeueMax(): number {
  const n = Number(process.env.GALAXUS_FEED_CRASH_REQUEUE_MAX ?? 3);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 3;
}

function crashRequeueWindowMs(): number {
  const hours = Number(process.env.GALAXUS_FEED_CRASH_REQUEUE_WINDOW_HOURS ?? 2);
  return Math.max(0.25, Number.isFinite(hours) ? hours : 2) * 3600 * 1000;
}

/** Hard-fail if someone reintroduces Next route dynamic-import (the Aug 2026 outage). */
function classifyFeedUploadError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err ?? "Feed upload failed");
  if (
    /cannot be imported from a Client Component/i.test(message) ||
    /server-only/i.test(message)
  ) {
    return (
      "Feed upload import path broken (server-only / Client Component). " +
      "Must call galaxus/ops/runFeedUpload — never import the Next feeds upload route module. " +
      `Original: ${message.slice(0, 160)}`
    );
  }
  return message || "Feed upload failed";
}

type FeedRunResult = {
  ok: boolean;
  runId: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
  counts?: Record<string, number | null>;
  uploaded?: Array<{ name: string; path: string; size: number }>;
  error?: string;
};

export type FeedPushStartResult = {
  ok: boolean;
  accepted?: boolean;
  queued?: boolean;
  runId?: string;
  triggerId?: string;
  error?: string;
  status?: number;
  drained?: boolean;
};

/** After container kill/redeploy, finishedAt stays null — keep short so night cron recovers. */
const STALE_FEED_RUN_MS = 90 * 60 * 1000;
/** Master+specs export/upload can run long on large catalogs; do not reap mid-flight. */
const STALE_MASTER_SPECS_RUN_MS = 3 * 60 * 60 * 1000;
/**
 * Stock/price usually take 10-15 min but heavy runs reach 2-4h on this catalog. A 90m
 * reaper marked those live runs failed and started a second export on top of them,
 * slowing both. Runs killed by a restart are closed by recoverFeedRunsAfterExecutorRestart,
 * so this window only has to catch a run hung inside a living process.
 */
const STALE_STOCK_PRICE_RUN_MS = 5 * 60 * 60 * 1000;

/** Triggers that may upload even when GALAXUS_FEED_UPLOADS_MANUAL_ONLY is on. */
function feedTriggerAllowsUpload(triggerSource?: FeedTriggerSource): boolean {
  return (
    triggerSource === "manual" ||
    triggerSource === "manual-pricing" ||
    triggerSource === "order-ingest" ||
    triggerSource === "shopify-post-sale" ||
    triggerSource === "admin" ||
    triggerSource === "partner-admin" ||
    triggerSource === "partner-order-fulfilled" ||
    triggerSource === "partner-shipment-fulfilled" ||
    triggerSource === "decathlon-partner-ship" ||
    triggerSource === "decathlon-partner-ship-reconciled" ||
    triggerSource === "partner-sync" ||
    triggerSource === "inventory-sync" ||
    triggerSource === "stx-refresh" ||
    triggerSource === "scraper"
  );
}

function feedScopeToUploadType(scope: FeedScope): string {
  if (scope === "full") return "all";
  if (scope === "master-specs") return "master-specs";
  if (scope === "stock") return "stock";
  if (scope === "price") return "offer";
  return "offer-stock";
}

async function callFeedUpload(
  origin: string,
  scope: FeedScope,
  manual: boolean,
  providerKeys?: string[],
  triggerSource?: FeedTriggerSource
) {
  const data = await runFeedUpload({
    origin,
    type: feedScopeToUploadType(scope),
    manual,
    providerKeysRaw: providerKeys?.length ? providerKeys.join(",") : "",
    triggerSource,
  });
  if (!data.ok) {
    throw new Error(data.error ?? `Feed upload failed (HTTP ${data.status})`);
  }
  return data;
}

async function collectManifestIds(runId: string) {
  const rows = await (prisma as any).galaxusExportManifest.findMany({
    where: { runId },
    select: { id: true },
  });
  return rows.map((row: any) => row.id);
}

export async function reconcileStaleFeedRuns(maxAgeMs = STALE_FEED_RUN_MS) {
  const prismaAny = prisma as any;
  const defaultCutoff = new Date(Date.now() - maxAgeMs);
  const masterCutoff = new Date(Date.now() - STALE_MASTER_SPECS_RUN_MS);
  const stockPriceCutoff = new Date(Date.now() - STALE_STOCK_PRICE_RUN_MS);

  // This runs on every poll. One read of the (0–2) open runs decides whether any of the three
  // sweeps has something to close; the UPDATEs below keep their own conditions and only run
  // when an open run is actually past its cutoff — instead of three UPDATE scans per poll.
  const openRuns: Array<{ scope: string | null; startedAt: Date | string }> =
    await prismaAny.galaxusFeedRun.findMany({
      where: { finishedAt: null },
      select: { scope: true, startedAt: true },
    });
  if (!Array.isArray(openRuns) || openRuns.length === 0) return;
  const stockPriceScopes = ["stock", "price", "stock-price", "full"];
  const hasStale = (matchesScope: (scope: string) => boolean, cutoff: Date) =>
    openRuns.some(
      (run) =>
        matchesScope(String(run.scope ?? "")) &&
        new Date(run.startedAt).getTime() < cutoff.getTime()
    );

  if (hasStale((scope) => scope === "master-specs", masterCutoff)) {
    await prismaAny.galaxusFeedRun.updateMany({
      where: {
        finishedAt: null,
        scope: "master-specs",
        startedAt: { lt: masterCutoff },
      },
      data: {
        finishedAt: new Date(),
        success: false,
        errorMessage: "Stale master-specs feed run timed out",
      },
    });
  }
  if (hasStale((scope) => stockPriceScopes.includes(scope), stockPriceCutoff)) {
    await prismaAny.galaxusFeedRun.updateMany({
      where: {
        finishedAt: null,
        scope: { in: stockPriceScopes },
        startedAt: { lt: stockPriceCutoff },
      },
      data: {
        finishedAt: new Date(),
        success: false,
        errorMessage: "Stale stock/price feed run timed out",
      },
    });
  }
  if (
    hasStale(
      (scope) => scope !== "master-specs" && !stockPriceScopes.includes(scope),
      defaultCutoff
    )
  ) {
    await prismaAny.galaxusFeedRun.updateMany({
      where: {
        finishedAt: null,
        scope: { notIn: ["master-specs", ...stockPriceScopes] },
        startedAt: { lt: defaultCutoff },
      },
      data: {
        finishedAt: new Date(),
        success: false,
        errorMessage: "Stale feed run timed out",
      },
    });
  }
}

/** RUNNING triggers with no finish — reaped so a dead worker cannot block a scope. */
const STALE_FEED_TRIGGER_MS = 90 * 60 * 1000;

/** Reset zombie RUNNING triggers; re-queue recent ones if no active feed. */
export async function reconcileStaleFeedTriggers() {
  const prismaAny = prisma as any;
  const cutoff = new Date(Date.now() - STALE_FEED_TRIGGER_MS);
  const failed = await prismaAny.galaxusFeedTrigger.updateMany({
    where: { status: "RUNNING", requestedAt: { lt: cutoff } },
    data: { status: "FAILED" },
  });

  const active = await prismaAny.galaxusFeedRun.findFirst({
    where: { finishedAt: null },
    select: { id: true },
  });
  if (active) return failed?.count ?? 0;

  const reset = await prismaAny.galaxusFeedTrigger.updateMany({
    where: { status: "RUNNING", requestedAt: { gte: cutoff } },
    data: { status: "PENDING", consumedAt: null },
  });
  return (failed?.count ?? 0) + (reset?.count ?? 0);
}

/**
 * The feed worker is the only executor, so any run still in flight when it boots died
 * with the previous process (OOM kill, redeploy). Close those runs and re-queue their
 * scope now instead of waiting out the stale window — a killed master-specs run used to
 * hold the scope for 3h and skip the whole day.
 */
export async function recoverFeedRunsAfterExecutorRestart(): Promise<{
  closedRuns: number;
  requeuedScopes: FeedScope[];
  hardStoppedScopes: FeedScope[];
}> {
  const prismaAny = prisma as any;
  const inFlight: Array<{ id: string; scope: string; triggerSource: string | null }> =
    await prismaAny.galaxusFeedRun.findMany({
      where: { finishedAt: null },
      select: { id: true, scope: true, triggerSource: true },
    });
  if (inFlight.length === 0) {
    return { closedRuns: 0, requeuedScopes: [], hardStoppedScopes: [] };
  }

  await prismaAny.galaxusFeedRun.updateMany({
    where: { id: { in: inFlight.map((row) => row.id) } },
    data: {
      finishedAt: new Date(),
      success: false,
      errorMessage: "Feed executor restarted mid-run (crash recovery)",
    },
  });
  await prismaAny.galaxusFeedTrigger.updateMany({
    where: { status: "RUNNING" },
    data: { status: "FAILED", consumedAt: new Date() },
  });

  const maxRequeues = crashRequeueMax();
  const windowMs = crashRequeueWindowMs();
  const windowHours = Math.round((windowMs / 3600000) * 10) / 10;
  const since = new Date(Date.now() - windowMs);
  const requeuedScopes: FeedScope[] = [];
  const hardStoppedScopes: FeedScope[] = [];

  for (const scope of new Set(inFlight.map((row) => row.scope as FeedScope))) {
    const recentCrashes = await prismaAny.galaxusFeedRun.count({
      where: {
        scope,
        success: false,
        finishedAt: { gte: since },
        errorMessage: { contains: "crash recovery" },
      },
    });
    if (maxRequeues === 0 || recentCrashes > maxRequeues) {
      hardStoppedScopes.push(scope);
      console.error("[GALAXUS][FEED] crash-loop hard-stop", {
        scope,
        recentCrashes,
        maxRequeues,
        windowHours,
      });
      await notifyGalaxusFeedCrashLoop({
        scope,
        crashCount: recentCrashes,
        windowHours,
      }).catch(() => undefined);
      continue;
    }
    // Re-queue under the dead run's own source: "manual" would force a live export plus
    // check-all (8/8 such recovery runs died on 2026-12-08/09, see feedRecovery.ts).
    const triggerSource = recoveryTriggerSource(
      inFlight.filter((row) => row.scope === scope).map((row) => row.triggerSource)
    );
    await enqueueFeedPushTrigger({ scope, triggerSource });
    requeuedScopes.push(scope);
  }
  return { closedRuns: inFlight.length, requeuedScopes, hardStoppedScopes };
}

function feedPushLockKey(scope: FeedScope) {
  return `galaxus:feed-push:${scope}`;
}

/**
 * Which scopes a given scope fully covers. A `stock-price` run produces the exact same
 * StockData + PriceData CSVs as separate `stock` and `price` runs; `full` additionally
 * produces master+specs. So a superset run/trigger makes its subsets redundant — and
 * running the subset too would re-scan the ~1M catalog for nothing. Used to collapse
 * (when both PENDING, identical freshness) or defer (subset while a superset is live).
 */
const SCOPE_COVERAGE: Record<FeedScope, FeedScope[]> = {
  full: ["master-specs", "stock-price", "stock", "price"],
  "stock-price": ["stock", "price"],
  "master-specs": [],
  stock: [],
  price: [],
};

/** True when `superset` strictly covers `subset` (same scope is not subsumption). */
function scopeSubsumes(superset: FeedScope, subset: FeedScope): boolean {
  if (superset === subset) return false;
  return (SCOPE_COVERAGE[superset] ?? []).includes(subset);
}

/** Any in-flight run whose scope strictly covers `scope` (e.g. stock-price covers stock). */
async function supersetRunActive(scope: FeedScope): Promise<FeedScope | null> {
  const supersets = (Object.keys(SCOPE_COVERAGE) as FeedScope[]).filter((s) =>
    scopeSubsumes(s, scope)
  );
  if (supersets.length === 0) return null;
  const active = await (prisma as any).galaxusFeedRun.findFirst({
    where: { finishedAt: null, scope: { in: supersets } },
    select: { scope: true },
  });
  return (active?.scope as FeedScope) ?? null;
}

/**
 * In-flight run of another data-feed scope (stock / price / stock-price / full). Each of
 * those is a full catalog build when the snapshot is not usable; two at once in the feed
 * worker's heap is what killed the process on 2026-12-08/09 (`stock` + `stock-price`
 * started 1–2 min apart, both dead at ~57 min, then "crash recovery" re-queues).
 */
async function conflictingDataFeedRunActive(scope: FeedScope): Promise<FeedScope | null> {
  const conflicting = conflictingDataFeedScopes(scope);
  if (conflicting.length === 0) return null;
  const active = await (prisma as any).galaxusFeedRun.findFirst({
    where: { finishedAt: null, scope: { in: conflicting } },
    select: { scope: true },
  });
  return (active?.scope as FeedScope) ?? null;
}

/** Active run for one scope — feeds no longer block each other globally. */
export async function getActiveFeedRun(
  scope?: FeedScope,
  opts?: { reconcile?: boolean }
) {
  // Reconcile is skippable so the advisory-xact-lock critical section stays short.
  // Running the 5 reconcile updateMany queries inside the 60s transaction is what
  // tipped it past timeout ("Transaction already closed … 173s") under the DB load
  // of a concurrent master-specs build. Callers on the hot path reconcile first,
  // outside the lock, then pass { reconcile: false }.
  if (opts?.reconcile !== false) {
    await reconcileStaleFeedRuns();
    await reconcileStaleFeedTriggers();
  }
  return (prisma as any).galaxusFeedRun.findFirst({
    where: {
      finishedAt: null,
      ...(scope ? { scope } : {}),
    },
    orderBy: { startedAt: "desc" },
  });
}

/**
 * True when a master-specs build is in flight. Master alone can peak near the
 * feed worker's whole heap on this catalog size, so a price/stock push starting
 * during its heavy phase is what tips the box into OOM. While master runs we
 * queue lighter pushes instead of racing it for RAM — they drain the moment it
 * finishes, so the only cost is a short delay, never a dropped/changed feed.
 * Stale master runs are reaped by getActiveFeedRun → reconcileStaleFeedRuns.
 */
async function masterSpecsRunActive(): Promise<boolean> {
  const active = await (prisma as any).galaxusFeedRun.findFirst({
    where: { finishedAt: null, scope: "master-specs" },
    select: { id: true },
  });
  return Boolean(active);
}

export async function countPendingFeedPushTriggers(scope?: FeedScope) {
  const prismaAny = prisma as any;
  return prismaAny.galaxusFeedTrigger.count({
    where: {
      status: "PENDING",
      ...(scope ? { scope } : {}),
    },
  });
}

/** One pending row per scope — bursts coalesce instead of flooding SFTP. */
export async function enqueueFeedPushTrigger(params: {
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
}): Promise<{ triggerId: string; created: boolean }> {
  const prismaAny = prisma as any;
  const existing = await prismaAny.galaxusFeedTrigger.findFirst({
    where: { scope: params.scope, status: "PENDING" },
    orderBy: { requestedAt: "asc" },
  });
  if (existing) {
    return { triggerId: String(existing.id), created: false };
  }
  const row = await prismaAny.galaxusFeedTrigger.create({
    data: {
      scope: params.scope,
      triggerSource: params.triggerSource ?? null,
    },
  });
  return { triggerId: String(row.id), created: true };
}

/**
 * Collapse duplicate PENDING triggers per scope (leftovers from old fail-requeue loops).
 * Keep oldest; mark the rest FAILED so drain cannot stack useless runs.
 */
export async function coalesceDuplicatePendingTriggers(): Promise<number> {
  const prismaAny = prisma as any;
  const pending: Array<{ id: string; scope: string; requestedAt: Date }> =
    await prismaAny.galaxusFeedTrigger.findMany({
      where: { status: "PENDING" },
      orderBy: { requestedAt: "asc" },
      select: { id: true, scope: true, requestedAt: true },
    });
  const keepByScope = new Map<string, string>();
  const dropIds = new Set<string>();
  for (const row of pending) {
    if (!keepByScope.has(row.scope)) {
      keepByScope.set(row.scope, row.id);
      continue;
    }
    dropIds.add(row.id);
  }
  // Cross-scope subsumption: when a superset scope is also PENDING (e.g. stock-price
  // alongside stock and price), the subset triggers are redundant — all are unstarted so
  // the superset run will push identical, equally-fresh StockData/PriceData. Collapsing
  // them turns 2-3 full catalog scans into one. Never drops a scope a superset does not
  // cover (master-specs stays unless a `full` is pending).
  const keptScopes = Array.from(keepByScope.keys()) as FeedScope[];
  for (const subset of keptScopes) {
    if (keptScopes.some((superset) => scopeSubsumes(superset, subset))) {
      const id = keepByScope.get(subset);
      if (id) dropIds.add(id);
    }
  }
  if (dropIds.size === 0) return 0;
  await prismaAny.galaxusFeedTrigger.updateMany({
    where: { id: { in: Array.from(dropIds) } },
    data: { status: "FAILED", consumedAt: new Date() },
  });
  return dropIds.size;
}

async function finalizeFeedTrigger(params: {
  feedTriggerId?: string;
  success: boolean;
  origin: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
}) {
  const prismaAny = prisma as any;
  if (params.feedTriggerId) {
    await prismaAny.galaxusFeedTrigger
      .update({
        where: { id: params.feedTriggerId },
        data: {
          status: params.success ? "DONE" : "FAILED",
          consumedAt: new Date(),
        },
      })
      .catch((err: unknown) => {
        console.warn("[GALAXUS][FEED][QUEUE] trigger finalize failed", {
          feedTriggerId: params.feedTriggerId,
          error: err,
        });
      });
  }

  if (params.success) {
    void drainFeedPushQueue(params.origin).catch((err) => {
      console.error("[GALAXUS][FEED][QUEUE] drain failed:", err);
    });
  }
}

function scheduleAsyncFeedRun(params: {
  feedRunId: string;
  runId: string;
  origin: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
  providerKeys?: string[];
  feedTriggerId?: string;
}) {
  const start = () =>
    executeFeedRun({
      feedRunId: params.feedRunId,
      runId: params.runId,
      origin: params.origin,
      scope: params.scope,
      triggerSource: params.triggerSource,
      providerKeys: params.providerKeys,
    })
      .then((result) =>
        finalizeFeedTrigger({
          feedTriggerId: params.feedTriggerId,
          success: result.ok,
          origin: params.origin,
          scope: params.scope,
          triggerSource: params.triggerSource,
        })
      )
      .catch((err) => {
        console.error("[GALAXUS][FEED][ASYNC] Background push failed:", err);
        return finalizeFeedTrigger({
          feedTriggerId: params.feedTriggerId,
          success: false,
          origin: params.origin,
          scope: params.scope,
          triggerSource: params.triggerSource,
        });
      });

  // Start immediately. after()/unref'd setTimeout silently drop work after ops/run returns 202,
  // leaving galaxusFeedRun rows stuck with finishedAt=null (countsJson=null) until stale reaper kills them.
  // Track the in-flight promise so the worker can drain gracefully on SIGTERM (deploy) instead of
  // killing a half-built feed mid-run ("crash recovery" loop that never ships).
  const p = start();
  activeFeedRunPromises.add(p);
  void p.finally(() => activeFeedRunPromises.delete(p));
}

/** In-process registry of detached feed-run promises for graceful shutdown. */
const activeFeedRunPromises = new Set<Promise<unknown>>();

/** How many feed runs are executing in this process right now. */
export function activeFeedRunCount(): number {
  return activeFeedRunPromises.size;
}

/**
 * Wait for all in-flight feed runs in this process to settle, up to `timeoutMs`.
 * Returns true if drained cleanly, false if the timeout elapsed first.
 * Called by the feed worker on SIGTERM so a deploy's container recreate lets the
 * current build finish (and populate the snapshot) instead of tearing it down.
 */
export async function awaitActiveFeedRuns(timeoutMs: number): Promise<boolean> {
  if (activeFeedRunPromises.size === 0) return true;
  const all = Promise.allSettled(Array.from(activeFeedRunPromises));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    await all;
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const drained = await Promise.race([all.then(() => true as const), timeout]);
  if (timer) clearTimeout(timer);
  return drained;
}

async function beginAsyncFeedRun(params: {
  origin: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
  providerKeys?: string[];
  feedTriggerId?: string;
}): Promise<FeedPushStartResult> {
  const runId = randomUUID();
  const feedRun = await (prisma as any).galaxusFeedRun.create({
    data: {
      runId,
      scope: params.scope,
      triggerSource: params.triggerSource ?? null,
      startedAt: new Date(),
      finishedAt: null,
      success: false,
      errorMessage: null,
      countsJson: null,
      manifestIds: [],
    },
  });

  scheduleAsyncFeedRun({
    feedRunId: feedRun.id,
    runId,
    origin: params.origin,
    scope: params.scope,
    triggerSource: params.triggerSource,
    providerKeys: params.providerKeys,
    feedTriggerId: params.feedTriggerId,
  });

  return {
    ok: true,
    accepted: true,
    runId,
    triggerId: params.feedTriggerId,
    status: 202,
  };
}

async function executeFeedRun(params: {
  feedRunId: string;
  runId: string;
  origin: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
  providerKeys?: string[];
}): Promise<FeedRunResult> {
  const { feedRunId, origin, scope, triggerSource, providerKeys } = params;
  let effectiveRunId = params.runId;
  let counts: Record<string, number | null> | undefined;
  let uploaded: Array<{ name: string; path: string; size: number }> | undefined;
  let error: string | undefined;

  if (GALAXUS_FEED_UPLOADS_DISABLED) {
    error = "Feed uploads are disabled";
  } else {
    try {
      const data = await callFeedUpload(
        origin,
        scope,
        feedTriggerAllowsUpload(triggerSource),
        providerKeys,
        triggerSource
      );
      counts = data?.counts ?? undefined;
      uploaded = Array.isArray(data?.uploaded) ? data.uploaded : undefined;
      if (data?.runId) {
        await (prisma as any).galaxusFeedRun.update({
          where: { id: feedRunId },
          data: { runId: String(data.runId) },
        });
        effectiveRunId = String(data.runId);
      }
    } catch (err: unknown) {
      error = classifyFeedUploadError(err);
    }
  }

  const manifestIds = await collectManifestIds(effectiveRunId);
  await (prisma as any).galaxusFeedRun.update({
    where: { id: feedRunId },
    data: {
      runId: effectiveRunId,
      finishedAt: new Date(),
      success: !error,
      errorMessage: error ?? null,
      countsJson: counts ?? null,
      manifestIds,
    },
  });

  if (error) {
    void notifyGalaxusFeedFailure({
      scope,
      triggerSource,
      runId: effectiveRunId,
      error,
    }).catch((err) => {
      console.error("[GALAXUS][FEED][ALERT] notify failed", err);
    });
  }

  return {
    ok: !error,
    runId: effectiveRunId,
    scope,
    triggerSource,
    counts,
    uploaded,
    error,
  };
}

export async function runFeedPipeline(params: {
  origin: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
  providerKeys?: string[];
}): Promise<FeedRunResult> {
  const { origin, scope, triggerSource, providerKeys } = params;
  const runId = randomUUID();
  const feedRun = await (prisma as any).galaxusFeedRun.create({
    data: {
      runId,
      scope,
      triggerSource: triggerSource ?? null,
      startedAt: new Date(),
      finishedAt: null,
      success: false,
      errorMessage: null,
      countsJson: null,
      manifestIds: [],
    },
  });
  return executeFeedRun({
    feedRunId: feedRun.id,
    runId,
    origin,
    scope,
    triggerSource,
    providerKeys,
  });
}

export async function startFeedPushAsync(params: {
  origin: string;
  scope: FeedScope;
  triggerSource?: FeedTriggerSource;
  providerKeys?: string[];
}): Promise<FeedPushStartResult> {
  const blocked = galaxusFeedPushBlocked({
    scope: params.scope,
    triggerSource: params.triggerSource,
  });
  if (blocked) {
    console.info("[GALAXUS][FEED][QUEUE] push skipped", blocked);
    return { ok: true, queued: false, status: 202, error: blocked };
  }

  const delegateToWorker = !galaxusFeedExecutorMayRunFeeds();

  // Reap stale runs/triggers OUTSIDE the lock so the transaction below only does the
  // lookup + insert — keeps it well under the 60s xact timeout even while master-specs
  // hammers the DB.
  await reconcileStaleFeedRuns().catch(() => undefined);
  await reconcileStaleFeedTriggers().catch(() => undefined);

  // Per-scope lock: stock/price/master can run in parallel (Galaxus accepts all 4 SFTP files).
  const locked = await withAdvisoryXactLock(feedPushLockKey(params.scope), async () => {
    const active = await getActiveFeedRun(params.scope, { reconcile: false });
    const cooldown =
      !active &&
      params.scope === "price" &&
      params.triggerSource === "shopify-post-sale" &&
      (await postSalePriceFeedCoolingDown());
    // Defer a subset while a superset run is live (stock-price/full already produce this
    // scope's data): enqueue so it drains after, never a dropped push.
    const covering = !active && (await supersetRunActive(params.scope));
    // One data-feed build at a time per process: a `stock` run live means `stock-price`
    // (or `price`) waits in the queue instead of starting a second catalog export.
    const siblingBuilding =
      !active && !covering && (await conflictingDataFeedRunActive(params.scope));
    // Give master-specs the box to itself — queue lighter pushes while it builds.
    const heavyMasterActive =
      params.scope !== "master-specs" && (await masterSpecsRunActive());
    if (
      active ||
      covering ||
      siblingBuilding ||
      delegateToWorker ||
      cooldown ||
      heavyMasterActive
    ) {
      const queued = await enqueueFeedPushTrigger({
        scope: params.scope,
        triggerSource: params.triggerSource,
      });
      return {
        ok: true,
        queued: true,
        runId: active?.runId,
        triggerId: queued.triggerId,
        status: 202,
      };
    }

    return beginAsyncFeedRun(params);
  });

  if (!locked.locked) {
    const queued = await enqueueFeedPushTrigger({
      scope: params.scope,
      triggerSource: params.triggerSource,
    });
    return {
      ok: true,
      queued: true,
      triggerId: queued.triggerId,
      status: 202,
    };
  }
  return locked.result;
}

/**
 * Start the oldest pending feed push when no run is active.
 * Called after each async feed completes and safe to invoke from cron/tick.
 */
async function tryStartPendingFeedPush(
  origin: string,
  pending: { id: string; scope: string; triggerSource: string | null }
): Promise<FeedPushStartResult | null> {
  const scope = pending.scope as FeedScope;
  // Drop leftover scraper master-specs triggers (pre-clean cut) — do not Prisma-stream.
  if (scope === "master-specs" && pending.triggerSource === "scraper") {
    const prismaAny = prisma as any;
    await prismaAny.galaxusFeedTrigger.updateMany({
      where: { id: pending.id, status: "PENDING" },
      data: {
        status: "CANCELLED",
        consumedAt: new Date(),
      },
    });
    console.info("[GALAXUS][FEED][QUEUE] cancelled scraper master-specs trigger", {
      id: pending.id,
    });
    return null;
  }
  const locked = await withAdvisoryXactLock(feedPushLockKey(scope), async () => {
    // Reconcile already ran in drainFeedPushQueue, outside this lock — keep the tx short.
    const active = await getActiveFeedRun(scope, { reconcile: false });
    if (active) return null;

    // Defer (never drop) a subset while a superset run is live: stock-price/full already
    // produce this scope's data. The row stays PENDING and drains after the superset
    // finishes (finalize -> drainFeedPushQueue) with fresh DB values, so no push is lost.
    const coveringScope = await supersetRunActive(scope);
    if (coveringScope) return null;

    // One data-feed build at a time: stay PENDING while another stock/price build is live;
    // its finalize drains the queue, so this row starts right after.
    if (await conflictingDataFeedRunActive(scope)) return null;

    // Leave lighter pushes PENDING while master-specs builds — they drain next tick.
    if (scope !== "master-specs" && (await masterSpecsRunActive())) return null;

    const prismaAny = prisma as any;
    const row = await prismaAny.galaxusFeedTrigger.findUnique({
      where: { id: pending.id },
      select: { status: true },
    });
    if (!row || row.status !== "PENDING") return null;

    await prismaAny.galaxusFeedTrigger.update({
      where: { id: pending.id },
      data: { status: "RUNNING", consumedAt: new Date() },
    });

    if (
      scope === "price" &&
      pending.triggerSource === "shopify-post-sale" &&
      (await postSalePriceFeedCoolingDown())
    ) {
      await prismaAny.galaxusFeedTrigger.update({
        where: { id: pending.id },
        data: { status: "PENDING", consumedAt: null },
      });
      return null;
    }

    return beginAsyncFeedRun({
      origin,
      scope,
      triggerSource: (pending.triggerSource as FeedTriggerSource) ?? "unknown",
      feedTriggerId: pending.id,
    });
  });

  if (!locked.locked) return null;
  return locked.result ?? null;
}

export async function drainFeedPushQueue(
  origin: string
): Promise<FeedPushStartResult | { ok: true; drained: false; delegatedToWorker?: boolean }> {
  if (!galaxusFeedExecutorMayRunFeeds()) {
    return { ok: true, drained: false, delegatedToWorker: true };
  }

  const prismaAny = prisma as any;
  // Reap stale runs/triggers once, up front and outside any lock, so each
  // tryStartPendingFeedPush transaction below stays short.
  await reconcileStaleFeedRuns().catch(() => undefined);
  await reconcileStaleFeedTriggers().catch(() => undefined);
  const coalesced = await coalesceDuplicatePendingTriggers().catch(() => 0);
  if (coalesced > 0) {
    console.info("[GALAXUS][FEED][QUEUE] coalesced duplicate PENDING triggers", { coalesced });
  }
  const pendingRows: Array<{ id: string; scope: string; triggerSource: string | null }> =
    await prismaAny.galaxusFeedTrigger.findMany({
      where: { status: "PENDING" },
      orderBy: { requestedAt: "asc" },
    });
  if (!pendingRows.length) return { ok: true, drained: false };

  pendingRows.sort((a, b) => {
    if (a.scope === "master-specs" && b.scope !== "master-specs") return -1;
    if (b.scope === "master-specs" && a.scope !== "master-specs") return 1;
    return 0;
  });

  const HEAVY_SCOPES = new Set(["master-specs", "full"]);
  const activeHeavy = await prismaAny.galaxusFeedRun.findFirst({
    where: { finishedAt: null, scope: { in: Array.from(HEAVY_SCOPES) } },
    select: { id: true, scope: true },
  });

  const seenScopes = new Set<string>();
  let lastStarted: FeedPushStartResult | null = null;
  let heavyRunning = Boolean(activeHeavy);
  for (const pending of pendingRows) {
    if (seenScopes.has(pending.scope)) continue;
    seenScopes.add(pending.scope);
    if (HEAVY_SCOPES.has(pending.scope) && heavyRunning) {
      console.info("[GALAXUS][FEED][QUEUE] deferring heavy scope until active finishes", {
        pendingScope: pending.scope,
        activeScope: activeHeavy?.scope ?? null,
      });
      continue;
    }
    const started = await tryStartPendingFeedPush(origin, pending);
    if (started) {
      lastStarted = started;
      if (HEAVY_SCOPES.has(pending.scope)) heavyRunning = true;
    }
  }

  if (!lastStarted) return { ok: true, drained: false };
  return { ...lastStarted, drained: true };
}

/**
 * Partner catalog edits must not run heavy feed work inline on the HTTP request.
 * Async stock-price push (same path as manual ops buttons).
 */
export async function requestFeedPush(params: {
  origin: string;
  scope: FeedScope;
  triggerSource: FeedTriggerSource;
  runNow?: boolean;
}) {
  const { origin, triggerSource, runNow = true } = params;
  const isStockPriceSideEffect =
    triggerSource === "manual-pricing" ||
    triggerSource === "partner-admin" ||
    triggerSource === "partner-order-fulfilled" ||
    triggerSource === "partner-shipment-fulfilled" ||
    triggerSource === "partner-sync";

  // Price, stock, and partner edits do not change catalog content.
  const scope: FeedScope =
    isStockPriceSideEffect && params.scope === "full" ? "stock-price" : params.scope;

  // Master/specs: nightly cron COPY→SFTP only. Scraper Prisma path hung/OOM'd for days.
  if (scope === "master-specs" && triggerSource === "scraper") {
    console.info(
      "[GALAXUS][FEED] skip scraper master-specs enqueue — use cron push-master-specs (COPY)"
    );
    return { ok: true, queued: false, skipped: "master_via_cron_copy" as const };
  }

  if (runNow && isStockPriceSideEffect) {
    return startFeedPushAsync({ origin, scope, triggerSource });
  }

  const queued = await enqueueFeedPushTrigger({ scope, triggerSource });
  if (runNow) {
    const drained = await drainFeedPushQueue(origin);
    if ("accepted" in drained && drained.accepted) return drained;
    if ("queued" in drained && drained.queued) return drained;
    return { ok: true, queued: true, triggerId: queued.triggerId };
  }
  return { ok: true, queued: true, triggerId: queued.triggerId };
}

/** @deprecated Prefer {@link drainFeedPushQueue} — kept for legacy callers. */
export async function runPendingFeedTriggers(params: { origin: string; scope: FeedScope }) {
  const drained = await drainFeedPushQueue(params.origin);
  if ("drained" in drained && !drained.drained) {
    return { ok: true, skipped: "no_pending_or_busy" as const };
  }
  return drained;
}

/**
 * Healthy cadence is a successful stock-price push every ~10-20 min. The old 6 h threshold
 * (plus an empty Slack webhook) let Galaxus prices go stale for up to 41 h unnoticed.
 * Tunable: GALAXUS_PRICE_FEED_STALE_MINUTES (default 60, min 15).
 */
const STALE_PRICE_FEED_MS =
  Math.max(15, Number.parseInt(process.env.GALAXUS_PRICE_FEED_STALE_MINUTES ?? "", 10) || 60) *
  60 *
  1000;
/** ProductData + SpecificationData — alert if nightly 04:00 COPY push missed (~26h). */
const STALE_MASTER_SPECS_FEED_MS = 26 * 60 * 60 * 1000;
/**
 * The COPY→SFTP can keep succeeding while re-shipping a stale snapshot (rebuild failing), so the
 * push-success check above stays green for days. Also alert when the snapshot REBUILD itself is
 * stale. Tunable: GALAXUS_MASTER_SPECS_REBUILD_STALE_HOURS (default 48, min 26 so a single missed
 * nightly does not page).
 */
const STALE_MASTER_SPECS_REBUILD_MS =
  Math.max(26, Number.parseInt(process.env.GALAXUS_MASTER_SPECS_REBUILD_STALE_HOURS ?? "", 10) || 48) *
  60 *
  60 *
  1000;
/** A whole PriceData file is ~620k rows; sales in a burst share one delayed upload. */
const POST_SALE_PRICE_FEED_COOLDOWN_MS = 10 * 60 * 1000;

async function postSalePriceFeedCoolingDown(): Promise<boolean> {
  const latest = await (prisma as any).galaxusFeedRun.findFirst({
    where: {
      scope: "price",
      triggerSource: "shopify-post-sale",
      success: true,
      finishedAt: { not: null },
    },
    orderBy: { finishedAt: "desc" },
    select: { finishedAt: true },
  });
  const finishedAt = latest?.finishedAt ? new Date(latest.finishedAt).getTime() : 0;
  return finishedAt > 0 && Date.now() - finishedAt < POST_SALE_PRICE_FEED_COOLDOWN_MS;
}

/**
 * Alert if no successful price / stock-price feed landed recently.
 * Catches silent outages even when individual runs are not retried.
 */
export async function checkGalaxusPriceFeedHealth(): Promise<{
  ok: boolean;
  lastSuccessAt: string | null;
  hoursSinceSuccess: number | null;
}> {
  const prismaAny = prisma as any;
  const lastOk = await prismaAny.galaxusFeedRun.findFirst({
    where: {
      success: true,
      scope: { in: ["price", "stock-price"] },
    },
    orderBy: { finishedAt: "desc" },
    select: { finishedAt: true, startedAt: true, scope: true },
  });
  const at: Date | null = lastOk?.finishedAt ?? lastOk?.startedAt ?? null;
  if (!at) {
    await notifyGalaxusFeedStale({
      hoursSinceSuccess: null,
      lastSuccessAt: null,
    });
    return { ok: false, lastSuccessAt: null, hoursSinceSuccess: null };
  }
  const ageMs = Date.now() - new Date(at).getTime();
  const hoursSinceSuccess = Math.round((ageMs / 3600000) * 10) / 10;
  if (ageMs > STALE_PRICE_FEED_MS) {
    await notifyGalaxusFeedStale({
      hoursSinceSuccess,
      lastSuccessAt: new Date(at).toISOString(),
    });
    return { ok: false, lastSuccessAt: new Date(at).toISOString(), hoursSinceSuccess };
  }
  return { ok: true, lastSuccessAt: new Date(at).toISOString(), hoursSinceSuccess };
}

export async function checkGalaxusMasterSpecsFeedHealth(): Promise<{
  ok: boolean;
  lastSuccessAt: string | null;
  hoursSinceSuccess: number | null;
}> {
  const prismaAny = prisma as any;
  const lastOk = await prismaAny.galaxusFeedRun.findFirst({
    where: { success: true, scope: "master-specs" },
    orderBy: { finishedAt: "desc" },
    select: { finishedAt: true, startedAt: true },
  });
  const at: Date | null = lastOk?.finishedAt ?? lastOk?.startedAt ?? null;
  if (!at) {
    await notifyGalaxusMasterSpecsFeedStale({
      hoursSinceSuccess: null,
      lastSuccessAt: null,
    });
    return { ok: false, lastSuccessAt: null, hoursSinceSuccess: null };
  }
  const ageMs = Date.now() - new Date(at).getTime();
  const hoursSinceSuccess = Math.round((ageMs / 3600000) * 10) / 10;
  if (ageMs > STALE_MASTER_SPECS_FEED_MS) {
    await notifyGalaxusMasterSpecsFeedStale({
      hoursSinceSuccess,
      lastSuccessAt: new Date(at).toISOString(),
      kind: "push",
    });
    return { ok: false, lastSuccessAt: new Date(at).toISOString(), hoursSinceSuccess };
  }
  // Push succeeded recently, but confirm it is shipping a FRESH snapshot — the rebuild can fail
  // (sweep timeout / OOM) while the cron falls back to re-SFTP'ing the last-good CSV, leaving
  // Galaxus on days-old data with a green push history.
  const meta = await prismaAny.galaxusFeedSnapshotMeta.findUnique({
    where: { id: "default" },
    select: { masterRebuiltAt: true },
  });
  const rebuiltAt: Date | null = meta?.masterRebuiltAt ?? null;
  const rebuildAgeMs = rebuiltAt ? Date.now() - new Date(rebuiltAt).getTime() : null;
  if (rebuildAgeMs != null && rebuildAgeMs > STALE_MASTER_SPECS_REBUILD_MS) {
    const rebuildHours = Math.round((rebuildAgeMs / 3600000) * 10) / 10;
    await notifyGalaxusMasterSpecsFeedStale({
      hoursSinceSuccess: rebuildHours,
      lastSuccessAt: new Date(rebuiltAt as Date).toISOString(),
      kind: "rebuild",
    });
    return { ok: false, lastSuccessAt: new Date(at).toISOString(), hoursSinceSuccess };
  }
  return { ok: true, lastSuccessAt: new Date(at).toISOString(), hoursSinceSuccess };
}
