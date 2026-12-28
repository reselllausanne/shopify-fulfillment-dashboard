import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { dryRunPlan, getBuyLagDays } from "@/lib/stockxAutoCheckout/queue";
import { runStockxAutoEasyAndEmailRest } from "@/lib/stockxAutoCheckout/runAutoBatch";
import {
  runShopifyBatchBuy,
  type ShopifyBatchBuyItem,
} from "@/lib/stockxAutoCheckout/shopifyBatchBuy";
import { runShopifyExpressDailyBuy } from "@/lib/stockxAutoCheckout/shopifyExpressDailyBuy";
import { recordExternalSpend, recordExternalSpendFromItems } from "@/lib/stockxBuyer/externalSpend";
import { liveBuyGuard, type LiveBuyGuardCode } from "@/lib/stockxBuyer/liveBuyGuard";
import {
  confirmStockxCheckout,
  getStockxCheckoutState,
  previewStockxCheckout,
  runStockxAutoCheckoutForOrder,
} from "@/lib/stockxCheckout";
import { isHostLocalRequest } from "@/lib/hostLocalRequest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Batch buy can run many sequential PDPs on one sticky session. */
export const maxDuration = 900;

function isLocalCron(req: NextRequest): boolean {
  // Host header alone is spoofable through nginx; see lib/hostLocalRequest.ts.
  return isHostLocalRequest(req.headers);
}

async function requireAdminOrLocalCron(req: NextRequest) {
  if (isLocalCron(req)) return true;
  const role = await getStaffRoleFromRequest(req);
  return role === "admin";
}

function serializeQueuePlan(plan: Awaited<ReturnType<typeof dryRunPlan>>) {
  return {
    timezone: plan.timezone,
    lagDays: plan.lagDays,
    monthKey: plan.monthKey,
    todayKey: plan.todayKey,
    cutoffSellDateKey: plan.cutoffSellDateKey,
    oldestUnlinkedSellDateKey: plan.oldestUnlinkedSellDateKey,
    oldestUnlinkedOrderName: plan.oldestUnlinkedOrderName,
    unlinkedThisMonthCount: plan.unlinkedThisMonth.length,
    lagEligibleCount: plan.lagEligible.length,
    cohortSellDateKey: plan.cohortSellDateKey,
    cohortCount: plan.cohort.length,
    orderNamesIfRunNow: plan.orderNamesIfRunNow,
    cohort: plan.cohort.map((o) => ({
      orderName: o.orderName,
      sellDateKey: o.sellDateKey,
      createdAt: o.createdAt.toISOString(),
      netSalesChf: o.netSalesChf,
    })),
  };
}

/** The guard's reasons, in the words of the page. */
const PAY_BLOCKED_FR: Record<LiveBuyGuardCode, string> = {
  halted: "l'acheteur automatique est arrêté, il faut d'abord le relancer.",
  card_alert: "la carte a été refusée, il faut d'abord la débloquer.",
  night_halt: "l'acheteur de nuit est arrêté, il faut d'abord le relancer.",
  spend_cap: "le plafond de dépense de l'acheteur est atteint.",
  buyer_running: "l'acheteur automatique tourne et utilise le même compte StockX.",
};

export async function GET(req: NextRequest) {
  if (!(await requireAdminOrLocalCron(req))) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const state = await getStockxCheckoutState();
  let queue = null;
  try {
    queue = serializeQueuePlan(await dryRunPlan({ lagDays: getBuyLagDays() }));
  } catch (e: any) {
    console.error("[STOCKX-CHECKOUT] queue plan failed", e?.message || e);
  }
  // The page greys its paying buttons with the reason, instead of refusing after the click.
  const guard = await liveBuyGuard().catch(() => null);
  const payBlocked = guard && !guard.allowed ? PAY_BLOCKED_FR[guard.code] ?? guard.message : null;
  return NextResponse.json({ ok: true, ...state, queue, payBlocked });
}

export async function POST(req: NextRequest) {
  if (!(await requireAdminOrLocalCron(req))) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action ?? "preview");
  // Live purchases share the buyer's halt / card alert / running state. `force` only skips
  // the "supervisor running" check and only for a signed-in admin, never for the host crons.
  const force = body.force === true && !isLocalCron(req);
  const guardLive = async () => {
    const g = await liveBuyGuard({ force });
    if (g.allowed) return null;
    console.warn(`[STOCKX-CHECKOUT] ${action} refused: ${g.code} — ${g.message}`);
    return NextResponse.json({ ok: false, error: g.message, blockedBy: g.code }, { status: 409 });
  };

  try {
    if (action === "preview") {
      const orderName = String(body.orderName ?? "").trim();
      if (!orderName) {
        return NextResponse.json({ ok: false, error: "Missing orderName" }, { status: 400 });
      }
      const preview = await previewStockxCheckout({
        orderName,
        slug: body.slug ? String(body.slug) : null,
        lineItemId: body.lineItemId ? String(body.lineItemId) : null,
      });
      return NextResponse.json({ ok: true, preview });
    }

    if (action === "confirm") {
      const previewId = String(body.previewId ?? "").trim();
      const confirmTotalChf = Number(body.confirmTotalChf);
      if (!previewId || !Number.isFinite(confirmTotalChf)) {
        return NextResponse.json(
          { ok: false, error: "previewId + confirmTotalChf required" },
          { status: 400 }
        );
      }
      const blocked = await guardLive();
      if (blocked) return blocked;
      const result = await confirmStockxCheckout({ previewId, confirmTotalChf });
      if (result.ok && result.totalChf != null) {
        await recordExternalSpend({ source: "admin:confirm", orderRef: null, stockxOrderNumber: result.stockxOrderNumber, totalChf: result.totalChf });
      }
      return NextResponse.json({ ...result }, { status: result.ok ? 200 : 409 });
    }

    if (action === "auto_one") {
      const orderName = String(body.orderName ?? "").trim();
      if (!orderName) {
        return NextResponse.json({ ok: false, error: "Missing orderName" }, { status: 400 });
      }
      if (!body.dryRun) {
        const blocked = await guardLive();
        if (blocked) return blocked;
      }
      const result = await runStockxAutoCheckoutForOrder({
        orderName,
        slug: body.slug ? String(body.slug) : null,
        lineItemId: body.lineItemId ? String(body.lineItemId) : null,
        dryRun: Boolean(body.dryRun),
      });
      if (!body.dryRun) await recordExternalSpendFromItems("admin:auto_one", [{ orderName, result }]);
      return NextResponse.json({ ok: true, result });
    }

    if (action === "queue_plan" || action === "dry_run_plan") {
      const lagDays =
        body.lagDays != null ? Number(body.lagDays) : getBuyLagDays();
      const plan = await dryRunPlan({
        lagDays: Number.isFinite(lagDays) ? lagDays : getBuyLagDays(),
      });
      return NextResponse.json({ ok: true, queue: serializeQueuePlan(plan) });
    }

    if (action === "auto_easy_email_rest") {
      const orderNames = Array.isArray(body.orderNames)
        ? body.orderNames.map((n) => String(n))
        : undefined;
      // Cron: confirmLive/go → Place Order. dryRun/previewOnly → classify only.
      // Admin UI posts dryRun true/false explicitly (no confirmLive) — keep that path.
      const confirmLive =
        body.confirmLive === true ||
        body.confirmLive === "true" ||
        body.go === true ||
        body.go === "true";
      const explicitDry =
        body.dryRun === true ||
        body.dryRun === "true" ||
        body.previewOnly === true ||
        body.previewOnly === "true";
      const dryRun = confirmLive ? false : explicitDry;
      const useQueue = body.useQueue !== false && body.useQueue !== "false";
      if (!dryRun) {
        const blocked = await guardLive();
        if (blocked) return blocked;
      }
      const summary = await runStockxAutoEasyAndEmailRest({
        days: body.days != null ? Number(body.days) : undefined,
        orderNames,
        dryRun,
        maxOrders: body.maxOrders != null ? Number(body.maxOrders) : undefined,
        useQueue,
        lagDays: body.lagDays != null ? Number(body.lagDays) : undefined,
      });
      if (!dryRun) await recordExternalSpendFromItems(isLocalCron(req) ? "cron:cashflow_lag" : "admin:auto_easy", summary.items);
      return NextResponse.json({
        ok: true,
        summary: {
          ...summary,
          queue: summary.queue ? serializeQueuePlan(summary.queue) : null,
        },
      });
    }

    if (action === "shopify_batch_buy" || action === "shopify-batch-buy") {
      const confirmLive =
        body.confirmLive === true ||
        body.confirmLive === "true" ||
        body.go === true ||
        body.go === "true";
      // Default dry-run unless confirmLive/go — never surprise Place Order.
      const dryRun = !confirmLive;
      // No default list: the old one held 13 orders of October.
      let items: ShopifyBatchBuyItem[] = [];
      if (Array.isArray(body.items) && body.items.length) {
        items = body.items.map((raw) => {
          const r = raw as Record<string, unknown>;
          return {
            orderName: String(r.orderName ?? ""),
            slug: String(r.slug ?? ""),
            sizeEU: String(r.sizeEU ?? ""),
            lineItemId: r.lineItemId != null ? String(r.lineItemId) : null,
          };
        });
      }
      if (!items.length) return NextResponse.json({ ok: false, error: "items required" }, { status: 400 });
      if (!dryRun) {
        const blocked = await guardLive();
        if (blocked) return blocked;
      }
      const summary = await runShopifyBatchBuy({
        items,
        dryRun,
        confirmLive,
      });
      if (!dryRun) await recordExternalSpendFromItems("admin:shopify_batch", summary.items);
      return NextResponse.json({ ok: true, summary });
    }

    // Daily Express drop catch-up: lag 0, EXPRESS lane only, operator digest email.
    if (action === "express_daily_buy" || action === "shopify_express_daily") {
      const dryRun =
        body.dryRun === true ||
        body.dryRun === "true" ||
        body.previewOnly === true ||
        !(body.confirmLive === true || body.confirmLive === "true" || body.go === true || body.go === "true");
      if (!dryRun) {
        const blocked = await guardLive();
        if (blocked) return blocked;
      }
      const summary = await runShopifyExpressDailyBuy({
        days: body.days != null ? Number(body.days) : 14,
        maxOrders: body.maxOrders != null ? Number(body.maxOrders) : 20,
        dryRun,
      });
      if (!dryRun) await recordExternalSpendFromItems(isLocalCron(req) ? "cron:express_daily" : "admin:express_daily", summary.items);
      return NextResponse.json({ ok: true, summary });
    }

    return NextResponse.json({ ok: false, error: "Unknown action" }, { status: 400 });
  } catch (error: any) {
    console.error("[STOCKX-CHECKOUT]", error?.message || error);
    return NextResponse.json(
      { ok: false, error: error?.message || "Checkout failed" },
      { status: 500 }
    );
  }
}
