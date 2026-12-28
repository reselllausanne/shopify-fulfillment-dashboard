import { zurichParts } from "@/lib/alerts/time";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import { goatSalesOf, goatSizeWords, type GoatSale } from "./goatSale";

/**
 * The phone rings when a customer orders a pair that is on sale at a GOAT price: a person buys it on GOAT
 * (or the GOAT buyer when it is on, lib/goat/buyer.ts, which rings by itself).
 * Every 10 minutes, 08:00–22:00 in Zurich, inside the ops background worker; once per pair. Nothing is ever bought.
 *
 *   on by default      GOAT_ORDER_ALERT=0 stops it
 */
export const ALERT_TICK_MS = 10 * 60_000;
/** Older orders are on « À acheter » only (the buyer stops waiting for GOAT at the same age, GOAT_WAIT_ORDER_AGE_MS). */
export const ALERT_MAX_AGE_MS = 72 * 3_600_000;
const ONCE_MS = 30 * 86_400_000;

export type AlertUnit = { id: string; gtin: string | null; sku: string | null; sizeLabel: string | null; orderRef: string; productName: string; express: boolean; orderedAt: Date | string };
export type AlertDeps = {
  openUnits: () => Promise<AlertUnit[]>;
  sales: (units: AlertUnit[]) => Promise<Map<string, GoatSale>>;
  /** Of these, the ones nobody has bought, our shelves do not hold and the GOAT buyer (when on) does not take. */
  toBuy: () => Promise<Set<string>>;
  notify: (m: NtfyMessage) => Promise<boolean>;
};

/** Pure: 08:00–22:00 in Zurich. */
export function inAlertHours(now: Date): boolean {
  const h = zurichParts(now).hour;
  return h >= 8 && h < 22;
}

/** Pure: what the phone says. */
export function goatOrderMessage(u: AlertUnit, s: GoatSale): NtfyMessage {
  return {
    title: `À acheter sur GOAT : ${u.orderRef}`,
    message: `${u.productName}${u.sizeLabel ? ` · ${u.sizeLabel}` : ""}\nGOAT : taille ${goatSizeWords(s.sizeUs)}, ${Math.round(s.usd)} USD, soit environ ${Math.round(s.chf)} CHF tout compris.\nPuis noter l'achat dans « À acheter ».`,
    priority: "high",
    tags: ["goat"],
    click: s.url,
    dedupeKey: `goat-order:${u.id}`,
    dedupeTtlMs: ONCE_MS,
  };
}

/** One pass. The to-do list is only built when a recent order is on a GOAT price. */
export async function runGoatOrderPass(deps: AlertDeps, now: Date = new Date()): Promise<{ onGoat: number; sent: number }> {
  const recent = (await deps.openUnits()).filter((u) => !u.express && now.getTime() - new Date(u.orderedAt).getTime() < ALERT_MAX_AGE_MS);
  const sales = recent.length ? await deps.sales(recent) : new Map<string, GoatSale>();
  if (!sales.size) return { onGoat: 0, sent: 0 };
  const toBuy = await deps.toBuy();
  let sent = 0;
  for (const u of recent) {
    const s = sales.get(u.id);
    if (s && toBuy.has(u.id) && (await deps.notify(goatOrderMessage(u, s)))) sent += 1;
  }
  return { onGoat: sales.size, sent };
}

function liveDeps(): AlertDeps {
  return {
    openUnits: async () => {
      const [{ prisma }, { listOpenUnits }] = await Promise.all([import("@/app/lib/prisma"), import("./book")]);
      return listOpenUnits(prisma);
    },
    sales: async (units) => goatSalesOf((await import("@/app/lib/prisma")).prisma, units),
    toBuy: async () => {
      const [{ prisma }, { buildTodo }] = await Promise.all([import("@/app/lib/prisma"), import("./todo")]);
      const { goatHalt, isGoatBuyerOn } = await import("@/lib/goat/claims");
      const [{ units }, robot] = await Promise.all([buildTodo(prisma, new Date(), { elsewhere: false }), isGoatBuyerOn() && !goatHalt() ? import("@/lib/goat/buyerDeps").then((m) => m.findGoatJobs()) : []]);
      const its = new Set(robot.map((j) => j.unitId));
      return new Set(units.filter((u) => (u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED") && !its.has(u.id)).map((u) => u.id));
    },
    notify: async (m) => (await import("@/lib/notify/ntfy")).notifyNtfy(m),
  };
}

export function startGoatOrderAlertLoop(): void {
  if (["0", "off", "false", "no"].includes(String(process.env.GOAT_ORDER_ALERT ?? "").trim().toLowerCase())) {
    console.info("[goat-order-alert] off (GOAT_ORDER_ALERT=0)");
    return;
  }
  const deps = liveDeps();
  const tick = async () => {
    try {
      if (inAlertHours(new Date())) {
        const r = await runGoatOrderPass(deps);
        if (r.onGoat) console.info("[goat-order-alert] pass", r);
      }
    } catch (err) {
      console.error("[goat-order-alert] pass failed", err instanceof Error ? err.message : err);
    } finally {
      setTimeout(() => void tick(), ALERT_TICK_MS).unref?.();
    }
  };
  console.info("[goat-order-alert] loop start");
  setTimeout(() => void tick(), 3 * 60_000).unref?.();
}
