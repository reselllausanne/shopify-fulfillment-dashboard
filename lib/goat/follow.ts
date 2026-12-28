/** Once a day: read the GOAT history and write what it says into the order book (lib/orderbook/goatSync.ts). */
import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { normalizeGoatOrder, type NormalizedGoatOrder } from "@/app/lib/goat/normalize";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { applyGoatOrders, goatWord } from "@/lib/orderbook/goatSync";
import { dropClaim, listClaims } from "./claims";
import { GOAT_SESSION_FILE, goatSessionExpiry, readGoatOrders } from "./read";

const STATE_FILE = path.join(process.cwd(), ".data", "goat-follow.json");
type State = { lastOkAt?: string; lastTryAt?: string; error?: string | null };

/** Pure: a read is due 24 h after the last good one; after a failure, again 6 h later. */
export function goatReadDue(now: Date, state: State): boolean {
  const since = (iso?: string) => (iso ? now.getTime() - Date.parse(iso) : Infinity);
  return since(state.lastOkAt) >= 24 * 3_600_000 && since(state.lastTryAt) >= 6 * 3_600_000;
}

async function warn(message: string): Promise<void> {
  await notifyNtfy({ title: "Resell · suivi GOAT", message, priority: "default", tags: ["warning"], dedupeKey: "goat-follow" });
}

/** A purchase of the GOAT buyer that GOAT cancelled: the StockX buyer may have the pair again. */
export async function freeCancelled(orders: Array<Pick<NormalizedGoatOrder, "number" | "orderNumber" | "statusKey" | "statusTitle">>, release: (key: string) => Promise<unknown> = async (key) => (await import("@/lib/stockxBuyer/control")).release(key)): Promise<string[]> {
  const gone = new Set(orders.filter((o) => goatWord(o.statusKey, o.statusTitle) === "CANCELLED").flatMap((o) => [o.number, o.orderNumber]));
  const freed = listClaims().filter((c) => c.status === "paid" && c.goatOrder && gone.has(c.goatOrder));
  for (const c of freed) {
    await release(c.key);
    dropClaim(c.key);
  }
  return freed.map((c) => c.key);
}

async function tick(now = new Date()): Promise<void> {
  if (!(await fs.stat(GOAT_SESSION_FILE).catch(() => null))) return;
  const state: State = await fs.readFile(STATE_FILE, "utf8").then((t) => JSON.parse(t) as State).catch(() => ({}));
  if (!goatReadDue(now, state)) return;
  state.lastTryAt = now.toISOString();
  try {
    const orders = (await readGoatOrders()).map((raw) => normalizeGoatOrder(raw)).filter((o): o is NormalizedGoatOrder => Boolean(o));
    const r = await applyGoatOrders(prisma, orders, now);
    await freeCancelled(orders);
    console.info("[goat] history read", { orders: orders.length, matched: r.matched, said: r.said });
    state.lastOkAt = now.toISOString();
    state.error = null;
    const expiry = goatSessionExpiry();
    if (expiry && expiry.getTime() - now.getTime() < 3 * 24 * 3_600_000) await warn(`La session GOAT expire le ${expiry.toLocaleDateString("fr-CH")} : se reconnecter à goat.com puis recopier la session.`);
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
    console.error("[goat] read failed", state.error.split("\n")[0]);
    await warn(state.error.split("\n")[0].slice(0, 200));
  }
  await fs.writeFile(STATE_FILE, JSON.stringify(state));
}

export function startGoatFollowLoop(): void {
  const run = async () => {
    try {
      await tick();
    } catch (err) {
      console.error("[goat] loop", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void run(), 30 * 60_000).unref?.();
    }
  };
  console.info("[goat] follow loop start (reads once a day when .data/goat-session.json exists)");
  setTimeout(() => void run(), 3 * 60_000).unref?.();
}
