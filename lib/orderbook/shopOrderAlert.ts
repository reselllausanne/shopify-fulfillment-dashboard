import type { NtfyMessage } from "@/lib/notify/ntfy";
import { ALERT_MAX_AGE_MS, ALERT_TICK_MS, inAlertHours } from "./goatOrderAlert";
import { scrapedShopOf, shopOrderMessage, shopSalesOf, type ShopAlertUnit, type ShopSale } from "./shopSale";

/**
 * The phone rings when a customer orders an article of a shop we read each night (Companys, Tally Weijl): a person
 * buys it there. Every 10 minutes, 08:00–22:00 in Zurich, in the ops background worker; once per order line.
 *
 *   on by default      SHOP_ORDER_ALERT=0 stops it
 */
export type ShopAlertDeps = {
  openUnits: () => Promise<ShopAlertUnit[]>;
  sales: (units: ShopAlertUnit[]) => Promise<Map<string, ShopSale>>;
  /** The units nobody has bought and our shelves do not hold. */
  toBuy: () => Promise<Set<string>>;
  notify: (m: NtfyMessage) => Promise<boolean>;
};

/** One pass. The to-do list is only built when a recent order comes from one of these shops. */
export async function runShopOrderPass(deps: ShopAlertDeps, now: Date = new Date()): Promise<{ fromShops: number; sent: number }> {
  const recent = (await deps.openUnits()).filter((u) => scrapedShopOf(u.sku) && now.getTime() - new Date(u.orderedAt).getTime() < ALERT_MAX_AGE_MS);
  if (!recent.length) return { fromShops: 0, sent: 0 };
  const [sales, toBuy] = await Promise.all([deps.sales(recent), deps.toBuy()]);
  const lines = new Map<string, ShopAlertUnit[]>();
  for (const u of recent) if (toBuy.has(u.id) && sales.has(u.id)) lines.set(u.lineRef, [...(lines.get(u.lineRef) ?? []), u]);
  let sent = 0;
  for (const units of lines.values()) if (await deps.notify(shopOrderMessage(units[0], units.length, sales.get(units[0].id)!))) sent += 1;
  return { fromShops: recent.length, sent };
}

function liveDeps(): ShopAlertDeps {
  return {
    openUnits: async () => {
      const [{ prisma }, { listOpenUnits }] = await Promise.all([import("@/app/lib/prisma"), import("./book")]);
      return listOpenUnits(prisma);
    },
    sales: async (units) => shopSalesOf((await import("@/app/lib/prisma")).prisma, units),
    toBuy: async () => {
      const [{ prisma }, { buildTodo }] = await Promise.all([import("@/app/lib/prisma"), import("./todo")]);
      const { units } = await buildTodo(prisma, new Date(), { elsewhere: false });
      return new Set(units.filter((u) => u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED").map((u) => u.id));
    },
    notify: async (m) => (await import("@/lib/notify/ntfy")).notifyNtfy(m),
  };
}

export function startShopOrderAlertLoop(): void {
  if (["0", "off", "false", "no"].includes(String(process.env.SHOP_ORDER_ALERT ?? "").trim().toLowerCase())) {
    console.info("[shop-order-alert] off (SHOP_ORDER_ALERT=0)");
    return;
  }
  const deps = liveDeps();
  const tick = async () => {
    try {
      if (inAlertHours(new Date())) {
        const r = await runShopOrderPass(deps);
        if (r.fromShops) console.info("[shop-order-alert] pass", r);
      }
    } catch (err) {
      console.error("[shop-order-alert] pass failed", err instanceof Error ? err.message : err);
    } finally {
      setTimeout(() => void tick(), ALERT_TICK_MS).unref?.();
    }
  };
  console.info("[shop-order-alert] loop start");
  setTimeout(() => void tick(), 4 * 60_000).unref?.();
}
