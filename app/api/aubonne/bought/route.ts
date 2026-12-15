import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { POST as manualEntry } from "@/app/api/galaxus/orders/[orderId]/stockx/manual-entry/route";
import { forgetAubonneOpenOrders } from "@/lib/aubonne/opportunity";
import { runOpsAction } from "@/lib/ops/opsActions";
import { linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";
import { answerShelfCheck } from "@/lib/aubonne/shelfStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fail = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status });

/**
 * « Acheté à Aubonne »: a person paid for a waiting Galaxus pair in the store. One call does both
 * things that must happen: the automatic buyer leaves the line alone, and the purchase is linked
 * with its cost through the same code as the « Manual entry » button.
 */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin" && role !== "logistics") return fail(401, "Réservé à l'admin et à la logistique.");

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const lineId = String(body.lineId ?? "").trim();
  const price = Number(String(body.priceChf ?? "").replace(",", "."));
  if (!lineId) return fail(400, "Ligne manquante.");
  if (!Number.isFinite(price) || price <= 0 || price > 2000) return fail(400, "Tape le prix payé en CHF.");

  const line = await prisma.galaxusOrderLine.findUnique({
    where: { id: lineId },
    select: { id: true, lineNumber: true, quantity: true, order: { select: { id: true, galaxusOrderId: true, deliveryType: true, cancelledAt: true } } },
  });
  if (!line) return fail(404, "Commande introuvable.");
  if (line.order.cancelledAt) return fail(409, "Cette commande est annulée.");

  const [matches, externals] = await Promise.all([
    prisma.galaxusStockxMatch.findMany({ where: { galaxusOrderLineId: line.id }, select: { unitIndex: true, stockxOrderNumber: true, stockxStatus: true } }),
    (prisma as any).galaxusExternalBuy.findMany({ where: { galaxusOrderLineId: line.id, cancelledAt: null }, select: { unitIndex: true } }),
  ]);
  const taken = new Set<number>([...matches.filter(linkedBuyBlocksNewPurchase), ...(externals as Array<{ unitIndex: number }>)].map((m) => m.unitIndex));
  const unitIndex = Array.from({ length: Math.max(1, Number(line.quantity) || 1) }, (_, i) => i).find((i) => !taken.has(i));
  if (unitIndex === undefined) return fail(409, "Cette paire est déjà achetée.");

  const orderRef = line.order.galaxusOrderId;
  const direct = String(line.order.deliveryType ?? "").toLowerCase() === "direct_delivery";
  // Hold first: the pair is already in our hands, the buyer must not buy it even if the link below fails.
  const held = await runOpsAction({
    action: "hold",
    lineKey: `galaxus:${line.id}:${unitIndex}`,
    channel: direct ? "galaxus_dd" : "galaxus_wh",
    orderRef,
    by: `${role}:aubonne`,
    reason: "Achetée en magasin à Aubonne",
  }).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));

  const linked = await manualEntry(
    new Request(req.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lineId: line.id,
        unitIndex,
        enrichFromStockx: false,
        data: {
          stockxOrderNumber: `MANUAL-AUBONNE-${orderRef}-${line.lineNumber}-${unitIndex + 1}`,
          supplierCost: price,
          stockxStatus: "MANUAL",
          stockxPurchaseDate: new Date().toISOString(),
        },
      }),
    }),
    { params: Promise.resolve({ orderId: line.order.id }) }
  );
  const answer = (await linked.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!linked.ok || !answer.ok) {
    return fail(500, `Achat non enregistré : ${answer.error ?? linked.status}.${held.ok ? " L'acheteur automatique est quand même bloqué sur cette paire." : ""}`);
  }
  forgetAubonneOpenOrders();
  await answerShelfCheck(line.id, "yes").catch(() => false);

  const next = direct ? "Scanne la boîte dans « Scan » pour sortir l'étiquette client." : `À mettre dans le carton Galaxus de la commande ${orderRef}.`;
  const warning = held.ok ? "" : " Attention : la mise en attente de l'acheteur a échoué.";
  return NextResponse.json({ ok: true, message: `Enregistré à ${price} CHF. ${next}${warning}` });
}
