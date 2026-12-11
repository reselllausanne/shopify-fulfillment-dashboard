import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** null: the count could not be read (table missing on this base, timeout); the home shows a dash. */
export type AdminSummary = {
  ok: true;
  at: string;
  requests: number | null;
  savTasks: number | null;
  lostParcels: number | null;
  refunds: number | null;
  toBuy: number | null;
  supplierOrders: number | null;
  routingIssues: number | null;
};

const TTL_MS = 60_000;
let cached: { at: number; body: AdminSummary } | null = null;

async function count(run: () => Promise<number>): Promise<number | null> {
  try {
    return await run();
  } catch (err) {
    console.warn("[admin-summary]", err instanceof Error ? err.message.slice(0, 160) : err);
    return null;
  }
}

/**
 * The owner's home: one indexed count per case to settle, nothing else (no list, no channel call).
 * The same answer is served for a minute, whoever asks.
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  const now = Date.now();
  if (cached && now - cached.at < TTL_MS) return NextResponse.json(cached.body, { headers: { "Cache-Control": "no-store" } });

  const [requests, savTasks, lostParcels, refunds, toBuy, supplierOrders, routingIssues] = await Promise.all([
    count(() => prisma.savRequest.count({ where: { status: "OPEN" } })),
    count(() => prisma.savTask.count({ where: { status: "OPEN", kind: { not: "LOST_PARCEL" } } })),
    count(() => prisma.savTask.count({ where: { status: "OPEN", kind: "LOST_PARCEL" } })),
    // A return checked at the warehouse waits for its refund (same step as the « Rembourser le retour » button).
    count(() => prisma.marketplaceReturn.count({ where: { localStatus: "inspected" } })),
    // Customer pairs nothing was bought for yet.
    count(() => prisma.orderBookUnit.count({ where: { state: "ORDERED", closedAt: null } })),
    count(() => prisma.supplierPurchaseOrder.count({ where: { status: { in: ["DRAFT", "ORDERED", "PAID", "SHIPPED"] } } })),
    count(() => prisma.orderRoutingIssue.count({ where: { status: "UNASSIGNED" } })),
  ]);
  const body: AdminSummary = { ok: true, at: new Date(now).toISOString(), requests, savTasks, lostParcels, refunds, toBuy, supplierOrders, routingIssues };
  cached = { at: now, body };
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}
