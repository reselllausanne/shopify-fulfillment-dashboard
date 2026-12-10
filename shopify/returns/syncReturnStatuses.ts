import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

/**
 * Shopify returns that end outside our tool (cancelled by staff, closed by hand,
 * deleted) are never re-read by `syncShopifyReturnsFromAdmin`, which only lists
 * active returns. This pass re-checks every locally pending Shopify return by id
 * and records the Shopify outcome. It never writes to Shopify.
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
        order { name cancelledAt displayFinancialStatus }
      }
    }
  }
`;

export type ShopifyReturnSnapshot = {
  status: string;
  closedAt: string | null;
  orderCancelledAt: string | null;
  financialStatus: string | null;
} | null;

export type ReturnSyncAction =
  | { kind: "set_local_status"; localStatus: string; reason: string }
  | { kind: "keep"; stale: boolean };

export function decideReturnSyncAction(
  snapshot: ShopifyReturnSnapshot,
  createdAt: Date,
  now: Date = new Date()
): ReturnSyncAction {
  if (!snapshot) {
    return { kind: "set_local_status", localStatus: "missing_on_shopify", reason: "Return not found on Shopify" };
  }
  const status = snapshot.status.toUpperCase();
  if (status === "CANCELED") {
    return { kind: "set_local_status", localStatus: "canceled_on_shopify", reason: "Return cancelled on Shopify" };
  }
  if (status === "DECLINED") {
    return { kind: "set_local_status", localStatus: "declined_on_shopify", reason: "Return declined on Shopify" };
  }
  if (status === "CLOSED") {
    return { kind: "set_local_status", localStatus: "closed_on_shopify", reason: "Return closed on Shopify outside the receipt flow" };
  }
  const ageDays = (now.getTime() - createdAt.getTime()) / 86_400_000;
  return { kind: "keep", stale: ageDays > STALE_DAYS };
}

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
            }
          : null
      );
    });
  }
  return out;
}

export async function planShopifyReturnStatusSync(now: Date = new Date()): Promise<ReturnSyncPlanRow[]> {
  const rows = await prisma.marketplaceReturn.findMany({
    where: { platform: "shopify", localStatus: { in: LOCAL_PENDING } },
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
      action: decideReturnSyncAction(snap, r.createdAt, now),
    };
  });
}

export async function applyShopifyReturnStatusSync(plan: ReturnSyncPlanRow[]): Promise<{ updated: number }> {
  let updated = 0;
  const at = new Date();
  for (const row of plan) {
    const current = await prisma.marketplaceReturn.findUnique({
      where: { id: row.id },
      select: { localStatus: true, auditLogJson: true },
    });
    if (!current || !LOCAL_PENDING.includes(current.localStatus)) continue;
    const audit = Array.isArray(current.auditLogJson) ? current.auditLogJson : [];
    if (row.action.kind === "set_local_status") {
      await prisma.marketplaceReturn.update({
        where: { id: row.id },
        data: {
          localStatus: row.action.localStatus,
          miraklStatus: row.shopifyStatus,
          syncedAt: at,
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
            },
          ],
        },
      });
      updated += 1;
    } else if (row.shopifyStatus) {
      await prisma.marketplaceReturn.update({
        where: { id: row.id },
        data: { miraklStatus: row.shopifyStatus, syncedAt: at },
      });
    }
  }
  return { updated };
}
