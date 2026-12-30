import { prisma } from "@/app/lib/prisma";
import { fillMissingItemPictures } from "@/lib/warehouse/itemPictures";
import { priceNewOwnPairs } from "@/lib/warehouse/ownPrices";
import { refreshAutoPrices } from "@/lib/warehouse/pricing";

/**
 * Keeps the depositors' automatic prices (rules « au marché », « sous le marché »…) in step with the market even
 * when nobody opens the portal: until now they were only recomputed when the depositor looked at his prices.
 * Started from the ops background worker (scripts/workers/opsBackgroundWorker.ts).
 *
 *   PARTNER_AUTO_PRICES=1               switch it on (OFF by default: nothing runs, nothing is read)
 *   PARTNER_AUTO_PRICES_INTERVAL_MS     default 30 min (never under 5 min)
 *
 * Each pass lists the partners that have at least one rule and refreshes them one by one; a partner that fails is
 * logged and the others go on. No session advisory lock: through the connection pool the lock and its release may
 * land on different connections; the refresh only writes a price that actually changed, so two passes at once
 * would do no harm (one ops worker runs in production anyway). The warehouse module itself reads no PARTNER_*
 * variable (lib/warehouse stays isolated), which is why this loop lives here.
 */

export function isPartnerAutoPricesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.PARTNER_AUTO_PRICES ?? "").trim() === "1";
}

export function autoPricesIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(Number(env.PARTNER_AUTO_PRICES_INTERVAL_MS ?? 30 * 60_000) || 0, 5 * 60_000);
}

type Db = typeof prisma;

export type AutoPricesPass = { partners: number; changed: number; failed: string[] };

/** One pass, testable with a fake client: lists the partners with rules, refreshes each (force: no 120 s throttle). */
export async function runAutoPricesPass(
  db: Db,
  refresh: (db: Db, partnerId: string) => Promise<{ changed: number }> = (d, id) => refreshAutoPrices(d as any, id, { force: true })
): Promise<AutoPricesPass> {
  const out: AutoPricesPass = { partners: 0, changed: 0, failed: [] };
  const rows = await db.$queryRaw<{ partnerId: string }[]>`SELECT DISTINCT "partnerId" FROM "WarehousePricingRule" ORDER BY "partnerId"`;
  for (const r of rows) {
    out.partners += 1;
    try {
      const res = await refresh(db, r.partnerId);
      out.changed += res.changed;
    } catch (err) {
      out.failed.push(r.partnerId);
      console.error("[partner-auto-prices] partner failed", r.partnerId, err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

export function startPartnerAutoPricesLoop(): void {
  if (!isPartnerAutoPricesEnabled()) {
    console.info("[partner-auto-prices] off (set PARTNER_AUTO_PRICES=1 to run)");
    return;
  }
  const intervalMs = autoPricesIntervalMs();
  const tick = async () => {
    let next = intervalMs;
    try {
      const table = await prisma.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('public."WarehousePricingRule"') IS NOT NULL AS ok`;
      if (!table[0]?.ok) {
        console.warn("[partner-auto-prices] table WarehousePricingRule absent: run the warehouse migration; retry in 10 min");
        next = 10 * 60_000;
      } else {
        const r = await runAutoPricesPass(prisma);
        // Our own pairs put in stock after their model was priced take its price.
        const own = await priceNewOwnPairs(prisma as any).catch((err) => {
          console.error("[partner-auto-prices] new own pairs failed", err instanceof Error ? err.message : String(err));
          return { priced: 0 };
        });
        const pictures = await fillMissingItemPictures(prisma as any).catch((err) => {
          console.error("[partner-auto-prices] article pictures failed", err instanceof Error ? err.message : String(err));
          return { filled: 0, missing: 0 };
        });
        console.info("[partner-auto-prices] pass", { partners: r.partners, changed: r.changed, failed: r.failed.length, newOwnPairs: own.priced, picturesFilled: pictures.filled, picturesMissing: pictures.missing });
      }
    } catch (err) {
      console.error("[partner-auto-prices] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), next).unref?.();
    }
  };
  console.info("[partner-auto-prices] loop start", { intervalMs });
  setTimeout(() => void tick(), 90_000).unref?.();
}
