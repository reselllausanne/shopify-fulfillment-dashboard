import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { runStxAwbResync } from "@/galaxus/jobs/stxAwbResync";
import { runGalaxusStockxAutoLinkSweep } from "@/galaxus/orders/autoLinkSweep";
import { runDecathlonAwbBackfill } from "@/lib/decathlonAwbBackfill";
import { runGalaxusAwbBackfill } from "@/lib/galaxusAwbBackfill";
import { AWB_BUDGET_EXHAUSTED, runAwbBackfill } from "@/lib/stockxAwbBackfill";
import { notifyStockxAuthBroken, sendStockxEmail } from "@/lib/stockxAuthAlert";
import { runStockxOrderOpsAlerts } from "@/lib/stockxOpsAlerts";
import { runStaleCancelSweep } from "@/lib/stockxDelayRebuy/sweepStaleCancelled";
import { runRelinkCancelledStockxBuys } from "@/shopify/orders/relinkCancelledStockxBuys";
import { readGalaxusStockxToken } from "@/lib/stockxGalaxusAuth";
import { isStockxAccountActive, primaryStockxAccount } from "@/lib/stockxAccounts";
import {
  canRefreshStockxAccount,
  refreshStockxToken,
  type StockxRefreshAccount,
  type StockxRefreshResult,
} from "@/lib/stockxSessionRefresh";
import { readServerStockxToken, stockxTokenExpiresAt } from "@/lib/stockxServerToken";
import { listStockxAccountTokens } from "@/lib/stockxToken";
import { runShopifyStockxAutoLinkSweep } from "@/shopify/orders/autoLinkStockxBuys";

const GALAXUS_EXPIRY_WARN_MS = 2 * 60 * 60 * 1000;
/** Cron curl --max-time 780; leave headroom so JSON always lands before kill. */
const AWB_ONLY_BUDGET_MS = 600_000;
/** Cap second-pass unit resync so it cannot eat the whole AWB budget alone. */
const AWB_CRON_RESYNC_LIMIT_UNITS = 80;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 800;

/**
 * The token as it is on disk, without opening a browser. Cron step 2 (autoLinkOnly) runs right after step 1
 * (refreshOnly) reminted both accounts; reopening Chromium here cost up to 7-9 of its 8 minutes whenever Turnstile
 * blocked the remint (2026-12-10: 2 Galaxus orders linked per hour out of 130 candidates).
 */
async function reuseStockxTokenFromDisk(account: StockxRefreshAccount): Promise<StockxRefreshResult> {
  const token =
    account === "galaxus" ? await readGalaxusStockxToken() : ((await readServerStockxToken())?.token ?? null);
  const expiresAt = token ? stockxTokenExpiresAt(token) : null;
  const ok = Boolean(token && expiresAt && expiresAt.getTime() > Date.now());
  return {
    ok,
    token: ok ? token : null,
    reused: ok,
    expiresAt: ok ? expiresAt : null,
    profileReset: false,
    needsManualLogin: !ok,
    error: ok ? null : `No valid StockX token on disk for account "${account}" (remint belongs to the refreshOnly step)`,
    reason: ok ? "reused" : "missing",
  };
}

function isLocalCron(req: NextRequest): boolean {
  const host = (req.headers.get("host") || "").toLowerCase();
  // Cron curls the container/host port directly — never the public nginx host.
  return host.startsWith("127.0.0.1") || host.startsWith("localhost");
}

function isAuthAbort(reason: string | null | undefined): boolean {
  return Boolean(reason && reason !== AWB_BUDGET_EXHAUSTED);
}

/**
 * Hourly cron path (scripts/stockx-awb-cron.sh → this route):
 * 1. refreshOnly — remint StockX session/token (galaxus; plus default only when STOCKX_ACCOUNTS lists it)
 * 2. autoLinkOnly — match new StockX buys → Galaxus + Shopify (+ ops alerts)
 * 3. awbOnly — enrich chainId + pull AWB/status (no remint/autolink redo; + ops alerts)
 *
 * Lightweight ops path (scripts/stockx-ops-alerts-cron.sh):
 * - opsAlertsOnly — runStockxOrderOpsAlerts only (survives autoLink timeout)
 *
 * Mid-hour AWB (scripts/stockx-awb-only-cron.sh):
 * - awbOnly — same as step 3 of hourly cron (no remint / autoLink)
 *
 * autoLink health (scripts/stockx-autolink-watch-cron.sh):
 * - autolinkFailAlert — email STOCKX_ALERT_EMAIL once when autoLink failed 2h in a row
 *
 * Runs inside the web process so Playwright can use the entrypoint Xvfb display.
 */
export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  try {
    const role = await getStaffRoleFromRequest(req);
    if (role !== "admin" && !isLocalCron(req)) {
      return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const forceRefresh = Boolean(body?.forceRefresh ?? false);
    // Cron splits remint from AWB so a hung backfill cannot starve token refresh.
    const refreshOnly = Boolean(body?.refreshOnly ?? false);
    // Auto-link-only: run the Galaxus + Shopify link sweeps then return, skipping the
    // heavy AWB backfill (which makes the full POST exceed the 780s cron timeout and
    // starves the link step). Lets linking run reliably 2×/day on its own.
    const autoLinkOnly = Boolean(body?.autoLinkOnly ?? false);
    // AWB-only: skip remint + autoLink (cron already ran those). Bound wall-clock so
    // curl --max-time 780 always gets a fresh JSON body instead of hanging 13m.
    const awbOnly = Boolean(body?.awbOnly ?? false);
    // Ops-alerts-only: no remint / autolink / AWB — digest survives autoLink hang.
    const opsAlertsOnly = Boolean(body?.opsAlertsOnly ?? false);
    // Watch cron: fire operator email when autoLink failed/timed out 2 consecutive hours.
    const autolinkFailAlert = Boolean(body?.autolinkFailAlert ?? false);
    // 30d window: recent matched buys that still need AWB / chainId (cron, not historical dump).
    const days = Number(body?.days ?? 30);
    const limit = Number(body?.limit ?? 60);
    const dryRun = Boolean(body?.dryRun ?? false);

    if (autolinkFailAlert) {
      const detail = String(
        body?.detail ??
          "StockX autoLink failed or timed out for 2 consecutive hourly cron runs."
      ).slice(0, 4000);
      const emailed = await sendStockxEmail(
        "[Resell] StockX autoLink failed ≥2h",
        [
          detail,
          "",
          "Hourly path: scripts/stockx-awb-cron.sh → autoLinkOnly.",
          "Check /var/log/resell/stockx-awb-sync.log for autolink http=/curl= lines.",
          `At: ${new Date().toISOString()}`,
        ].join("\n")
      );
      console.log(
        `[STOCKX-AWB-SYNC] autolinkFailAlert emailed=${emailed} elapsedMs=${Date.now() - startedAt}`
      );
      return NextResponse.json({
        ok: true,
        autolinkFailAlert: true,
        emailed,
        elapsedMs: Date.now() - startedAt,
      });
    }

    if (opsAlertsOnly) {
      const opsAlerts = await runStockxOrderOpsAlerts({ days, dryRun }).catch((err: any) => ({
        ok: false,
        error: String(err?.message ?? err),
      }));
      // Fire-and-forget: a rebuy checkout takes minutes, cron curl max-time is 240s.
      if (!dryRun) {
        void runRelinkCancelledStockxBuys()
          .then((r) => r.ran && (r.linked.length || r.ambiguous.length) && console.log(`[RELINK-CANCELLED] ${JSON.stringify(r)}`))
          .catch((err) => console.error("[RELINK-CANCELLED] failed", err));
        void runStaleCancelSweep()
          .then((r) => r.ran && console.log(`[CANCEL-SWEEP] ${JSON.stringify(r)}`))
          .catch((err) => console.error("[CANCEL-SWEEP] failed", err));
      }
      console.log(
        `[STOCKX-AWB-SYNC] opsAlertsOnly elapsedMs=${Date.now() - startedAt} newAlerts=${
          (opsAlerts as any)?.newAlerts ?? "?"
        } emailed=${(opsAlerts as any)?.emailed ?? false}`
      );
      return NextResponse.json({
        ok: (opsAlerts as any)?.ok !== false,
        opsAlertsOnly: true,
        elapsedMs: Date.now() - startedAt,
        opsAlerts,
      });
    }

    const remainingBudgetMs = () => Math.max(30_000, 480_000 - (Date.now() - startedAt));

    const runGalaxusAutoLinkRaw = () =>
      dryRun || refreshOnly || awbOnly || body?.skipGalaxusAutoLink === true
        ? Promise.resolve(null)
        : runGalaxusStockxAutoLinkSweep({
            days: Number(body?.galaxusAutoLinkDays ?? 30),
            budgetMs: remainingBudgetMs(),
          }).catch((err: any) => ({ ok: false, error: String(err?.message ?? err) }));
    const runGalaxusAutoLink = async () => {
      const res: any = await runGalaxusAutoLinkRaw();
      if (res && res.ok === false && res.error === "no_stockx_token" && Number(res.candidateOrders ?? 0) > 0) {
        await notifyStockxAuthBroken({
          account: "all",
          error: "Galaxus auto-link sweep found no valid StockX token",
          pendingGalaxusOrders: Number(res.candidateOrders ?? 0),
        }).catch(() => undefined);
      }
      return res;
    };

    const runShopifyAutoLinkRaw = () =>
      dryRun || refreshOnly || awbOnly || body?.skipShopifyAutoLink === true
        ? Promise.resolve(null)
        : runShopifyStockxAutoLinkSweep({
            days: Number(body?.shopifyAutoLinkDays ?? 30),
            maxLines: Number(body?.shopifyAutoLinkLimit ?? 200),
            dryRun,
            budgetMs: remainingBudgetMs(),
          }).catch((err: any) => ({ ok: false, error: String(err?.message ?? err) }));
    const runShopifyAutoLink = async () => {
      const res: any = await runShopifyAutoLinkRaw();
      if (res && res.ok === false && res.error === "no_stockx_token" && Number(res.unmatchedLines ?? 0) > 0) {
        await notifyStockxAuthBroken({
          account: primaryStockxAccount(),
          error: "Shopify auto-link sweep found no valid StockX token",
        }).catch(() => undefined);
      }
      return res;
    };

    const runAwbPasses = async (token: string, deadlineAt: number) => {
      const remaining = () => Math.max(0, deadlineAt - Date.now());
      const sharedBase = { token, days, limit, dryRun, includeFulfilled: false as const };

      console.log(
        `[STOCKX-AWB-SYNC] awb passes start budgetMs=${remaining()} limit=${limit} days=${days}`
      );

      // Fair split: the Shopify pass used to consume the whole budget, starving the Galaxus
      // backfill + stx-unit resync (warehouse boxes never got an AWB -> scan NOT_FOUND).
      const totalBudget = remaining();
      const slice = (fraction: number) =>
        Math.max(5_000, Math.min(remaining(), Math.floor(totalBudget * fraction)));
      const shopify = await runAwbBackfill({ ...sharedBase, budgetMs: slice(0.3) });
      const extraTokens = (await listStockxAccountTokens())
        .map((account) => account.token)
        .filter((t) => t !== token);
      const galaxus = await runGalaxusAwbBackfill({
        ...sharedBase,
        extraTokens,
        budgetMs: slice(0.3),
      });
      const decathlon = await runDecathlonAwbBackfill({
        ...sharedBase,
        budgetMs: slice(0.05),
      });

      let stxResync: Awaited<ReturnType<typeof runStxAwbResync>> | null = null;
      if (!dryRun && remaining() > 15_000) {
        try {
          stxResync = await runStxAwbResync({
            token,
            tokens: extraTokens,
            limitUnits: AWB_CRON_RESYNC_LIMIT_UNITS,
            budgetMs: remaining(),
          });
        } catch (error: any) {
          console.warn("[STOCKX-AWB-SYNC] stx-resync failed:", error?.message ?? error);
        }
      } else if (!dryRun) {
        stxResync = {
          scannedUnits: 0,
          uniqueOrders: 0,
          updatedUnits: 0,
          updatedOrders: 0,
          budgetExhausted: true,
        };
      }

      const channelAbort =
        shopify.abortedReason || galaxus.abortedReason || decathlon.abortedReason || null;
      const budgetExhausted =
        channelAbort === AWB_BUDGET_EXHAUSTED || Boolean(stxResync?.budgetExhausted);
      const authAborted =
        isAuthAbort(shopify.abortedReason) ||
        isAuthAbort(galaxus.abortedReason) ||
        isAuthAbort(decathlon.abortedReason);
      const abortedReason = authAborted
        ? shopify.abortedReason && isAuthAbort(shopify.abortedReason)
          ? shopify.abortedReason
          : galaxus.abortedReason && isAuthAbort(galaxus.abortedReason)
            ? galaxus.abortedReason
            : decathlon.abortedReason
        : budgetExhausted
          ? AWB_BUDGET_EXHAUSTED
          : null;

      console.log(
        `[STOCKX-AWB-SYNC] awb passes done elapsedMs=${Date.now() - startedAt} updated=${
          shopify.updated + galaxus.updated + decathlon.updated
        } abortedReason=${abortedReason ?? "none"}`
      );

      return {
        shopify,
        galaxus,
        decathlon,
        stxResync,
        abortedReason,
        // Partial OK when only budget ran out — operator sees drained counts, cron gets JSON.
        ok: !authAborted,
        budgetExhausted,
      };
    };

    // Cron step 3: tokens already reminted; do not reopen Chromium / redo autoLink.
    if (awbOnly) {
      const token = (await readServerStockxToken())?.token ?? null;
      if (!token) {
        return NextResponse.json(
          { ok: false, awbOnly: true, error: "No valid StockX token" },
          { status: 401 }
        );
      }
      const budgetMs = Math.min(
        Math.max(Number(body?.budgetMs ?? AWB_ONLY_BUDGET_MS) || AWB_ONLY_BUDGET_MS, 60_000),
        700_000
      );
      const passes = await runAwbPasses(token, Date.now() + budgetMs);
      // Ops digest here too — survives autoLink timeout on the hourly cron path.
      const opsAlerts = dryRun
        ? null
        : await runStockxOrderOpsAlerts({ days }).catch((err: any) => ({
            ok: false,
            error: String(err?.message ?? err),
          }));
      if (opsAlerts) {
        console.log(
          `[STOCKX-AWB-SYNC] awbOnly opsAlerts newAlerts=${(opsAlerts as any)?.newAlerts ?? "?"} emailed=${
            (opsAlerts as any)?.emailed ?? false
          }`
        );
      }
      return NextResponse.json({
        ok: passes.ok,
        awbOnly: true,
        elapsedMs: Date.now() - startedAt,
        shopify: passes.shopify,
        galaxus: passes.galaxus,
        decathlon: passes.decathlon,
        stxResync: passes.stxResync,
        opsAlerts,
        scanned: passes.shopify.scanned + passes.galaxus.scanned + passes.decathlon.scanned,
        candidates:
          passes.shopify.candidates + passes.galaxus.candidates + passes.decathlon.candidates,
        updated: passes.shopify.updated + passes.galaxus.updated + passes.decathlon.updated,
        emailsSent: passes.shopify.emailsSent,
        enrichHealed: passes.shopify.enrichHealed,
        enrichFailed: passes.shopify.enrichFailed,
        authFailures:
          passes.shopify.authFailures + passes.galaxus.authFailures + passes.decathlon.authFailures,
        abortedReason: passes.abortedReason,
        budgetExhausted: passes.budgetExhausted,
        items: [
          ...passes.shopify.items.map((item) => ({ ...item, channel: "shopify" as const })),
          ...passes.galaxus.items,
          ...passes.decathlon.items,
        ],
      });
    }

    // Sequential: both accounts drive a headed Chromium on the same Xvfb display.
    // autoLinkOnly never opens a browser: the tokens are the ones step 1 (refreshOnly) left on disk, and the whole
    // budget goes to the link sweeps.
    const galaxusRefresh = autoLinkOnly && !forceRefresh
      ? await reuseStockxTokenFromDisk("galaxus")
      : (await canRefreshStockxAccount("galaxus"))
        ? await refreshStockxToken({ force: forceRefresh, account: "galaxus" })
        : null;
    // Single-account mode (the default since 2026-12-10, see lib/stockxAccounts.ts): the retired
    // "default" profile is neither reminted (8 min behind Turnstile every hour) nor alerted on, and
    // the AWB passes run on the galaxus bearer.
    const defaultAccountActive = isStockxAccountActive("default");
    const refresh: StockxRefreshResult = defaultAccountActive
      ? autoLinkOnly && !forceRefresh
        ? await reuseStockxTokenFromDisk("default")
        : await refreshStockxToken({ force: forceRefresh })
      : galaxusRefresh ?? (await reuseStockxTokenFromDisk("galaxus"));
    if (defaultAccountActive && !refresh.ok && !autoLinkOnly) {
      await notifyStockxAuthBroken({ account: "default", error: refresh.error }).catch(() => undefined);
    }
    const galaxusToken = galaxusRefresh?.token ?? (await readGalaxusStockxToken());
    const galaxusExpiresAt = galaxusToken ? stockxTokenExpiresAt(galaxusToken) : null;
    const galaxusExpiringSoon =
      !galaxusExpiresAt || galaxusExpiresAt.getTime() - Date.now() < GALAXUS_EXPIRY_WARN_MS;
    if (!autoLinkOnly && ((galaxusRefresh && !galaxusRefresh.ok) || (!galaxusRefresh && galaxusExpiringSoon))) {
      await notifyStockxAuthBroken({
        account: "galaxus",
        error:
          galaxusRefresh?.error ??
          (galaxusExpiresAt
            ? `token expires ${galaxusExpiresAt.toISOString()}; no profile/credentials for auto-refresh`
            : "token missing or expired; no profile/credentials for auto-refresh"),
      }).catch(() => undefined);
    }
    const token = refresh.token ?? (await readServerStockxToken())?.token ?? null;

    if (refreshOnly) {
      // BOTH accounts must be healthy. OR-ok previously returned HTTP 200 when default
      // reused a live JWT while galaxus remint was dead (CF/Turnstile) — cron treated
      // refresh as success and the operator saw no failure signal.
      const ok = Boolean(refresh.ok && (galaxusRefresh == null || galaxusRefresh.ok));
      const error = ok
        ? null
        : refresh.error || galaxusRefresh?.error || "StockX refresh failed";
      return NextResponse.json(
        {
          ok,
          refreshOnly: true,
          refresh: {
            ok: refresh.ok,
            reused: refresh.reused,
            expiresAt: refresh.expiresAt?.toISOString() ?? null,
            needsManualLogin: refresh.needsManualLogin,
            error: refresh.error,
            reason: refresh.reason ?? null,
          },
          galaxusRefresh: galaxusRefresh
            ? {
                ok: galaxusRefresh.ok,
                reused: galaxusRefresh.reused,
                expiresAt: galaxusRefresh.expiresAt?.toISOString() ?? null,
                error: galaxusRefresh.error,
                reason: galaxusRefresh.reason ?? null,
              }
            : null,
          needsManualLogin: Boolean(refresh.needsManualLogin || (!galaxusRefresh?.ok && galaxusExpiringSoon)),
          error,
        },
        { status: ok ? 200 : 401 }
      );
    }

    if (!token) {
      // Galaxus sweep can still use Galaxus-file token; Shopify needs default account.
      const galaxusAutoLink = await runGalaxusAutoLink();
      const shopifyAutoLink = await runShopifyAutoLink();
      return NextResponse.json(
        {
          ok: false,
          error: refresh.error || "No valid StockX token",
          needsManualLogin: refresh.needsManualLogin,
          refresh,
          galaxusAutoLink,
          shopifyAutoLink,
        },
        { status: 401 }
      );
    }

    // Match new STX buys first so AWB pass can fill them same hour.
    const galaxusAutoLink = await runGalaxusAutoLink();
    const shopifyAutoLink = await runShopifyAutoLink();
    // Orders with a plausible buy candidate (buyable-in-progress / medium email) — the
    // hard-unlinked Shopify UNLINKED alert must skip these to avoid double-alerting.
    const excludeShopifyOrderNames = Array.isArray((shopifyAutoLink as any)?.candidateOrderNames)
      ? ((shopifyAutoLink as any).candidateOrderNames as string[])
      : [];

    if (autoLinkOnly) {
      // Operator alerts (cancel/refund/delay/not-purchased/unlinked) fire here — this
      // lightweight path always completes, so the operator is notified reliably every run
      // (to me first; customer milestone flow already skips cancelled/delayed).
      const opsAlerts = dryRun
        ? null
        : await runStockxOrderOpsAlerts({ days, excludeShopifyOrderNames }).catch((err: any) => ({
            ok: false,
            error: String(err?.message ?? err),
          }));
      return NextResponse.json({
        ok: true,
        autoLinkOnly: true,
        refresh: { ok: refresh.ok, reused: refresh.reused, error: refresh.error },
        galaxusRefresh: galaxusRefresh
          ? { ok: galaxusRefresh.ok, reused: galaxusRefresh.reused, error: galaxusRefresh.error }
          : null,
        galaxusAutoLink,
        shopifyAutoLink,
        opsAlerts,
      });
    }

    // Dashboard / manual full path: still bound so a runaway resync cannot hang forever.
    const fullDeadline = Date.now() + Math.max(60_000, remainingBudgetMs() + 120_000);
    const passes = await runAwbPasses(token, fullDeadline);

    const opsAlerts = dryRun
      ? null
      : await runStockxOrderOpsAlerts({ days, excludeShopifyOrderNames }).catch((err: any) => ({
          ok: false,
          error: String(err?.message ?? err),
        }));

    return NextResponse.json({
      ok: passes.ok,
      elapsedMs: Date.now() - startedAt,
      refresh: {
        ok: refresh.ok,
        reused: refresh.reused,
        expiresAt: refresh.expiresAt?.toISOString() ?? null,
        needsManualLogin: refresh.needsManualLogin,
        error: refresh.error,
      },
      galaxusRefresh: galaxusRefresh
        ? {
            ok: galaxusRefresh.ok,
            reused: galaxusRefresh.reused,
            expiresAt: galaxusRefresh.expiresAt?.toISOString() ?? null,
            error: galaxusRefresh.error,
          }
        : null,
      shopify: passes.shopify,
      galaxus: passes.galaxus,
      decathlon: passes.decathlon,
      galaxusAutoLink,
      shopifyAutoLink,
      stxResync: passes.stxResync,
      opsAlerts,
      scanned: passes.shopify.scanned + passes.galaxus.scanned + passes.decathlon.scanned,
      candidates:
        passes.shopify.candidates + passes.galaxus.candidates + passes.decathlon.candidates,
      updated: passes.shopify.updated + passes.galaxus.updated + passes.decathlon.updated,
      emailsSent: passes.shopify.emailsSent,
      enrichHealed: passes.shopify.enrichHealed,
      enrichFailed: passes.shopify.enrichFailed,
      authFailures:
        passes.shopify.authFailures + passes.galaxus.authFailures + passes.decathlon.authFailures,
      abortedReason: passes.abortedReason,
      budgetExhausted: passes.budgetExhausted,
      items: [
        ...passes.shopify.items.map((item) => ({ ...item, channel: "shopify" as const })),
        ...passes.galaxus.items,
        ...passes.decathlon.items,
      ],
    });
  } catch (error: any) {
    console.error("[STOCKX-AWB-SYNC] Error:", error?.message || error);
    return NextResponse.json(
      { ok: false, error: error?.message || "Internal error" },
      { status: 500 }
    );
  }
}
