import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

/**
 * Shopify returns that end outside our tool (cancelled by staff, closed by hand,
 * deleted) are never re-read by `syncShopifyReturnsFromAdmin`, which only lists
 * active returns. This pass re-checks every locally pending Shopify return by id
 * and records the Shopify outcome. It never writes to Shopify.
 *
 * Until 2026-12-11 it ran only by hand and parked every ended return in a limbo
 * status (canceled_on_shopify, closed_on_shopify…) that no screen listed, so the
 * files stayed open forever. Now it runs by itself (at most hourly, from the
 * returns screen) and closes what is unambiguous, journaled:
 *   - cancelled / declined on Shopify, no parcel here       -> canceled
 *   - closed on Shopify with a refund made after the return -> completed
 * What needs a person (closed without a refund, deleted, a receipt that failed)
 * keeps its *_on_shopify status and shows in « À remettre à plat ».
 */

const LOCAL_PENDING = ["pending_receipt", "failed"];
const STALE_DAYS = 30;

const RETURN_NODES_QUERY = `#graphql
  query ReturnStatusesForSync($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Return {
        id
        name
        status
        closedAt
        createdAt
        order { name cancelledAt displayFinancialStatus refunds(first: 20) { createdAt } }
      }
    }
  }
`;

export type ShopifyReturnSnapshot = {
  status: string;
  closedAt: string | null;
  orderCancelledAt: string | null;
  financialStatus: string | null;
  /** A refund on the order made after the return was opened. */
  refundedSinceReturn?: boolean;
} | null;

export type ReturnSyncAction =
  | { kind: "set_local_status"; localStatus: string; reason: string }
  | { kind: "keep"; stale: boolean };

export function decideReturnSyncAction(
  snapshot: ShopifyReturnSnapshot,
  createdAt: Date,
  now: Date = new Date(),
  localStatus: string = "pending_receipt"
): ReturnSyncAction {
  if (!snapshot) {
    return { kind: "set_local_status", localStatus: "missing_on_shopify", reason: "Return not found on Shopify" };
  }
  const status = snapshot.status.toUpperCase();
  // Nothing received here: a cancelled return has nothing left to do. A failed receipt may mean the parcel is here.
  const nothingHere = localStatus === "pending_receipt";
  if (status === "CANCELED") {
    return nothingHere
      ? { kind: "set_local_status", localStatus: "canceled", reason: "Return cancelled on Shopify, no parcel received: closed automatically" }
      : { kind: "set_local_status", localStatus: "canceled_on_shopify", reason: "Return cancelled on Shopify" };
  }
  if (status === "DECLINED") {
    return nothingHere
      ? { kind: "set_local_status", localStatus: "canceled", reason: "Return declined on Shopify, no parcel received: closed automatically" }
      : { kind: "set_local_status", localStatus: "declined_on_shopify", reason: "Return declined on Shopify" };
  }
  if (status === "CLOSED") {
    return nothingHere && snapshot.refundedSinceReturn
      ? { kind: "set_local_status", localStatus: "completed", reason: "Return closed and refunded on Shopify outside the app: closed automatically" }
      : { kind: "set_local_status", localStatus: "closed_on_shopify", reason: "Return closed on Shopify outside the receipt flow" };
  }
  const ageDays = (now.getTime() - createdAt.getTime()) / 86_400_000;
  return { kind: "keep", stale: ageDays > STALE_DAYS };
}

/** Local statuses the sync ends for good (the others wait for the SAV in « À remettre à plat »). */
const AUTO_TERMINAL = new Set(["canceled", "completed"]);

export type ReturnSyncPlanRow = {
  id: string;
  externalReturnId: string;
  orderName: string | null;
  createdAt: Date;
  localStatus: string;
  shopifyStatus: string | null;
  financialStatus: string | null;
  action: ReturnSyncAction;
};

async function fetchSnapshots(ids: string[]): Promise<Map<string, ShopifyReturnSnapshot>> {
  const out = new Map<string, ShopifyReturnSnapshot>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const res = await shopifyGraphQL<{ nodes: Array<any | null> }>(RETURN_NODES_QUERY, { ids: chunk });
    if (res.errors?.length) {
      throw new Error(`Shopify return status lookup failed: ${JSON.stringify(res.errors).slice(0, 300)}`);
    }
    const nodes = res.data?.nodes ?? [];
    chunk.forEach((id, idx) => {
      const node = nodes[idx];
      out.set(
        id,
        node?.id
          ? {
              status: String(node.status || ""),
              closedAt: node.closedAt ?? null,
              orderCancelledAt: node.order?.cancelledAt ?? null,
              financialStatus: node.order?.displayFinancialStatus ?? null,
              refundedSinceReturn: (node.order?.refunds ?? []).some(
                (r: any) => r?.createdAt && node.createdAt && new Date(r.createdAt).getTime() >= new Date(node.createdAt).getTime() - 60_000
              ),
            }
          : null
      );
    });
  }
  return out;
}

export async function planShopifyReturnStatusSync(now: Date = new Date()): Promise<ReturnSyncPlanRow[]> {
  const rows = await prisma.marketplaceReturn.findMany({
    // A parcel the post brought back is our own file, not a Shopify return: one such id refused the whole question.
    where: { platform: "shopify", localStatus: { in: LOCAL_PENDING }, externalReturnId: { startsWith: "gid://" } },
    select: { id: true, externalReturnId: true, externalOrderId: true, createdAt: true, localStatus: true },
    orderBy: { createdAt: "asc" },
  });
  const snapshots = await fetchSnapshots(rows.map((r) => r.externalReturnId));
  return rows.map((r) => {
    const snap = snapshots.get(r.externalReturnId) ?? null;
    return {
      id: r.id,
      externalReturnId: r.externalReturnId,
      orderName: r.externalOrderId,
      createdAt: r.createdAt,
      localStatus: r.localStatus,
      shopifyStatus: snap?.status ?? null,
      financialStatus: snap?.financialStatus ?? null,
      action: decideReturnSyncAction(snap, r.createdAt, now, r.localStatus),
    };
  });
}

export async function applyShopifyReturnStatusSync(plan: ReturnSyncPlanRow[]): Promise<{ updated: number }> {
  let updated = 0;
  const at = new Date();
  for (const row of plan) {
    const current = await prisma.marketplaceReturn.findUnique({
      where: { id: row.id },
      select: { localStatus: true, auditLogJson: true, rawJson: true },
    });
    if (!current || !LOCAL_PENDING.includes(current.localStatus)) continue;
    const audit = Array.isArray(current.auditLogJson) ? current.auditLogJson : [];
    const raw = (current.rawJson && typeof current.rawJson === "object" && !Array.isArray(current.rawJson) ? current.rawJson : {}) as Record<string, any>;
    // The stored Shopify status follows Shopify (it stayed "OPEN" on every ended file).
    const rawJson = row.shopifyStatus && raw.return ? { ...raw, return: { ...raw.return, status: row.shopifyStatus } } : undefined;
    if (row.action.kind === "set_local_status") {
      const terminal = AUTO_TERMINAL.has(row.action.localStatus);
      // Only if still where we read it: a SAV action in between wins.
      const res = await prisma.marketplaceReturn.updateMany({
        where: { id: row.id, localStatus: current.localStatus },
        data: {
          localStatus: row.action.localStatus,
          miraklStatus: row.shopifyStatus,
          syncedAt: at,
          ...(terminal ? { processStep: "close_done", completedAt: at } : {}),
          ...(rawJson ? { rawJson } : {}),
          auditLogJson: [
            ...audit,
            {
              at: at.toISOString(),
              step: "shopify_status_sync",
              ok: true,
              fromLocalStatus: current.localStatus,
              toLocalStatus: row.action.localStatus,
              shopifyStatus: row.shopifyStatus,
              financialStatus: row.financialStatus,
              reason: row.action.reason,
              auto: terminal,
            },
          ],
        },
      });
      updated += res.count;
    } else if (row.shopifyStatus) {
      await prisma.marketplaceReturn.update({
        where: { id: row.id },
        data: { miraklStatus: row.shopifyStatus, syncedAt: at, ...(rawJson ? { rawJson } : {}) },
      });
    }
  }
  return { updated };
}

const AUTO_SYNC_CURSOR = "shopify_return_status";
const AUTO_SYNC_EVERY_MS = 60 * 60_000;

/**
 * The status sync, by itself: at most once an hour (cursor in marketplace_return_sync_cursors), claimed first so
 * two screens never run it together. Reads Shopify, writes only our database. Never throws.
 */
export async function maybeAutoSyncShopifyReturnStatuses(now: Date = new Date()): Promise<{ ran: boolean; updated?: number; error?: string }> {
  try {
    const cutoff = new Date(now.getTime() - AUTO_SYNC_EVERY_MS);
    await prisma.marketplaceReturnSyncCursor.upsert({
      where: { platform: AUTO_SYNC_CURSOR },
      create: { platform: AUTO_SYNC_CURSOR, lastSuccessfulSyncAt: null },
      update: {},
    });
    const claim = await prisma.marketplaceReturnSyncCursor.updateMany({
      where: { platform: AUTO_SYNC_CURSOR, OR: [{ lastSuccessfulSyncAt: null }, { lastSuccessfulSyncAt: { lt: cutoff } }] },
      data: { lastSuccessfulSyncAt: now },
    });
    if (claim.count !== 1) return { ran: false };
    const plan = await planShopifyReturnStatusSync(now);
    const { updated } = await applyShopifyReturnStatusSync(plan);
    return { ran: true, updated };
  } catch (error) {
    console.warn("[RETURNS][STATUS-SYNC][AUTO]", error);
    return { ran: false, error: error instanceof Error ? error.message : String(error) };
  }
}
