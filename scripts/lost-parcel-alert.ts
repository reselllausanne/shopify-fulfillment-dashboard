/**
 * Lost-parcel alert (VPS cron, weekdays). A shipped Shopify parcel whose Swiss Post
 * tracking has not moved for 2 business days is pushed to ntfy once, so Théo can chase it
 * (find it, call La Poste, rebuy the pair). Read-only: never touches Shopify or the DB.
 *
 *   npx tsx scripts/lost-parcel-alert.ts [--dry-run] [--days=30]
 */
import { prisma } from "@/app/lib/prisma";
import { fetchSwissPostMailpieceDetail, fetchSwissPostMailpieceEvents } from "@/lib/swissPost";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { LOST_PARCEL_BUSINESS_DAYS, businessDaysSince, isStuck, lastEventAt } from "@/lib/lostParcel/stuck";

const DRY = process.argv.includes("--dry-run");
const DAYS = Number(process.argv.find((a) => a.startsWith("--days="))?.split("=")[1] ?? 30);
const MAX = 200;
const CONCURRENCY = 4;

type Row = {
  shopifyOrderId: string;
  shopifyOrderName: string | null;
  trackingNumber: string;
  swissPostLabelId: string | null;
  swissPostBarcode: string | null;
  createdAt: Date;
};

async function main() {
  const now = new Date();
  const since = new Date(now.getTime() - DAYS * 86_400_000);
  const rows: Row[] = await prisma.shopifyFulfillmentRecord.findMany({
    where: {
      createdAt: { gte: since },
      NOT: { swissPostStatus: { in: ["DELIVERED", "RETURNED", "WAITING_FOR_PICKUP"] } },
    },
    orderBy: { createdAt: "desc" },
    take: MAX,
    select: {
      shopifyOrderId: true,
      shopifyOrderName: true,
      trackingNumber: true,
      swissPostLabelId: true,
      swissPostBarcode: true,
      createdAt: true,
    },
  });

  const orders = await prisma.shopifyOrder.findMany({
    where: { shopifyOrderId: { in: [...new Set(rows.map((r) => r.shopifyOrderId))] } },
    select: { shopifyOrderId: true, cancelledAt: true, financialStatus: true },
  });
  const skip = new Set(
    orders
      .filter((o) => o.cancelledAt || /refunded/i.test(String(o.financialStatus ?? "")))
      .map((o) => o.shopifyOrderId)
  );

  const todo = rows.filter((r) => !skip.has(r.shopifyOrderId) && businessDaysSince(r.createdAt, now) >= LOST_PARCEL_BUSINESS_DAYS);
  let checked = 0;
  let stuck = 0;
  let failed = 0;
  const queue = [...todo];

  async function worker() {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const key = r.swissPostLabelId || r.trackingNumber || r.swissPostBarcode || "";
      if (!key) continue;
      try {
        const [detail, events] = await Promise.all([
          fetchSwissPostMailpieceDetail(key),
          fetchSwissPostMailpieceEvents(key),
        ]);
        if (!detail.ok && !events.ok) {
          failed++;
          continue;
        }
        checked++;
        const status: string | null = detail.data?.status?.status ?? null;
        const lastMoveAt = lastEventAt(events.data) ?? r.createdAt;
        if (!isStuck({ status, lastMoveAt, now })) continue;
        stuck++;
        const order = r.shopifyOrderName || r.shopifyOrderId;
        const days = businessDaysSince(lastMoveAt, now);
        const last = detail.data?.status?.title || "aucun scan";
        console.log(`STUCK ${order} ${r.trackingNumber} ${days}j ouvrés — ${last}`);
        if (!DRY) {
          await notifyNtfy({
            title: `Colis bloqué ${order}`,
            message: `Aucun mouvement depuis ${days} jours ouvrés (dernier statut : ${last}). Suivi ${r.trackingNumber}. À chercher / appeler la Poste, puis rebuy si perdu.`,
            priority: "high",
            tags: ["package", "warning"],
            dedupeKey: `lost-parcel:${r.shopifyOrderId}:${r.trackingNumber}`,
          });
        }
      } catch (e) {
        failed++;
        console.error(`ERR ${r.shopifyOrderName ?? r.shopifyOrderId}`, e instanceof Error ? e.message : e);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(JSON.stringify({ candidates: rows.length, eligible: todo.length, checked, stuck, failed, dryRun: DRY }));
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
