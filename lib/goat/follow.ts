/**
 * Reads the GOAT history and writes what it says into the order book (lib/orderbook/goatSync.ts) and the channel's own
 * record of the purchase (link.ts): every 2 h while a GOAT purchase is on its way, once a day otherwise.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { normalizeGoatOrder, type NormalizedGoatOrder } from "@/app/lib/goat/normalize";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { applyGoatOrders, goatNumber, goatWord } from "@/lib/orderbook/goatSync";
import { goatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { draftCostChf } from "./buyRules";
import { dropClaim, listClaims } from "./claims";
import { linkGoatPurchase } from "./link";
import { GOAT_SESSION_FILE, goatSessionExpiry, readGoatOrders } from "./read";

const STATE_FILE = path.join(process.cwd(), ".data", "goat-follow.json");
type State = { lastOkAt?: string; lastTryAt?: string; error?: string | null };

/** Pure: a read is due 2 h after the last one while a purchase is on its way; otherwise 24 h, and 6 h after a failure. */
export function goatReadDue(now: Date, state: State, awaited = false): boolean {
  const since = (iso?: string) => (iso ? now.getTime() - Date.parse(iso) : Infinity) / 3_600_000;
  return awaited ? since(state.lastTryAt) >= 2 : since(state.lastOkAt) >= 24 && since(state.lastTryAt) >= 6;
}

async function warn(message: string): Promise<void> {
  await notifyNtfy({ title: "Resell · suivi GOAT", message, priority: "default", tags: ["warning"], dedupeKey: "goat-follow", dedupeTtlMs: 24 * 3_600_000 });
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
  const awaited = await prisma.orderBookUnit.count({ where: { supplierName: { equals: "GOAT", mode: "insensitive" }, supplierRef: { not: null }, state: { in: ["BOUGHT", "IN_TRANSIT"] } } });
  if (!goatReadDue(now, state, awaited > 0)) return;
  state.lastTryAt = now.toISOString();
  try {
    const orders = (await readGoatOrders()).map((raw) => normalizeGoatOrder(raw)).filter((o): o is NormalizedGoatOrder => Boolean(o));
    // Bought by the machine: the cost of that day, kept on its mark. Typed by hand: what the card paid, at today's dollar.
    const cost = new Map(listClaims().flatMap((c) => (c.status === "paid" && c.goatOrder && c.chf ? [[c.goatOrder, c.chf] as const] : [])));
    const model = await goatCostModel().catch(() => null);
    const chf = (number: string, cents?: number | null) => cost.get(number) ?? (cents && model ? draftCostChf({ totalCents: cents }, model) : null);
    const r = await applyGoatOrders(prisma, orders, now, (u, word, o) => linkGoatPurchase(u, { number: u.supplierRef!, word, tracking: o.awb, trackingUrl: o.trackingUrl, chf: chf(goatNumber(u.supplierRef), o.finalPriceCents) }));
    await freeCancelled(orders);
    if (r.cancelled.length) await notifyNtfy({ title: `GOAT a annulé ${r.cancelled.length > 1 ? `${r.cancelled.length} achats` : "un achat"}`, message: `${r.cancelled.join("\n")}\nLes acheteurs automatiques cherchent un autre vendeur.`, priority: "default", tags: ["warning"] });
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
  console.info("[goat] follow loop start (every 2 h while a purchase is on its way, else once a day, when .data/goat-session.json exists)");
  setTimeout(() => void run(), 3 * 60_000).unref?.();
}
