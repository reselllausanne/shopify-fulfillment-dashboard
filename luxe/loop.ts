/**
 * The Luxe watch inside the ops background worker (scripts/workers/opsBackgroundWorker.ts). Idle without
 * .data/luxe-session.json; LUXE_WATCH=0 stops it. State and last result: .data/luxe-watch.json.
 *   every 10 minutes  orders on Luxe pieces → phone
 *   every hour        new promo codes on the whole shop → moved off the Luxe pieces (promos.ts)
 *   every 6 hours     every piece read at the supplier (watch.ts)
 */
import fs from "node:fs/promises";
import path from "node:path";
import { chfRates } from "@/lib/fx/chf";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { inAlertHours } from "@/lib/orderbook/goatOrderAlert";
import { luxeOrderMessage, luxeToBuy } from "./orderAlert";
import { leaveLuxeOut, wholeShopPromos } from "./promos";
import { LUXE_SESSION_FILE, supplierReader } from "./session";
import { applyStep, luxePieces } from "./shop";
import { isBlind, passDue, runPass, takeAllOff, type PassReport, type WatchDeps, type WatchState } from "./watch";

const STATE_FILE = path.join(process.cwd(), ".data", "luxe-watch.json");
const TICK_MS = 10 * 60_000;
const PROMOS_EVERY_MS = 3_600_000;

type State = WatchState & { allOff?: boolean; last?: PassReport };

export function liveDeps(): WatchDeps {
  return {
    pieces: () => luxePieces(),
    read: supplierReader(),
    eurChf: async () => (await chfRates()).EUR!,
    apply: applyStep,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

const say = (message: string, priority: "default" | "high") => notifyNtfy({ title: "Resell · Luxe", message, priority, tags: ["warning"], dedupeKey: `luxe-watch:${priority}` });
const words = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 300);

async function watchTick(now: Date): Promise<void> {
  const state: State = await fs.readFile(STATE_FILE, "utf8").then((t) => JSON.parse(t) as State).catch(() => ({}));
  if (!passDue(now, state)) return;
  state.lastTryAt = now.toISOString();
  state.firstTryAt ??= state.lastTryAt;
  const deps = liveDeps();
  try {
    const r = await runPass(deps);
    state.lastOkAt = new Date().toISOString();
    state.error = null;
    state.allOff = false;
    state.last = r;
    console.info("[luxe] pass", { pieces: r.pieces, read: r.read, gone: r.gone.length, back: r.back.length, prices: r.prices.length, errors: r.errors });
    if (r.errors.length) await say(`${r.errors.length} pièces Luxe non mises à jour : ${r.errors[0]}`, "default");
  } catch (err) {
    state.error = words(err);
    console.error("[luxe] pass failed", state.error);
    if (isBlind(now, state) && !state.allOff) {
      const n = await takeAllOff(deps);
      state.allOff = true;
      await say(`Rien lu chez le fournisseur depuis 24 h : ${n} pièces retirées de la vente, elles reviendront seules. ${state.error}`, "high");
    } else await say(state.error, "default");
  }
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 1));
}

/** Unit → messages tried since the start: at most three, then the phone has it (or a person sees « À acheter »). */
const rung = new Map<string, number>();

async function orderTick(now: Date): Promise<void> {
  if (!inAlertHours(now)) return;
  const [{ prisma }, { listOpenUnits }] = await Promise.all([import("@/app/lib/prisma"), import("@/lib/orderbook/book")]);
  const units = luxeToBuy(await listOpenUnits(prisma, { channels: ["SHOPIFY"], states: ["ORDERED"] }), now);
  for (const u of units.filter((x) => (rung.get(x.id) ?? 0) < 3)) {
    const piece = (await luxePieces(`sku:${u.sku}`)).find((p) => p.sku === u.sku) ?? null;
    const reading = piece ? await supplierReader()(piece.source.handle).catch(() => null) : null;
    rung.set(u.id, (await notifyNtfy(luxeOrderMessage(u, piece, reading))) ? 3 : (rung.get(u.id) ?? 0) + 1);
  }
}

let promosAt = 0;
async function promoTick(now: Date): Promise<void> {
  if (now.getTime() - promosAt < PROMOS_EVERY_MS) return;
  promosAt = now.getTime();
  for (const d of await wholeShopPromos()) {
    await leaveLuxeOut(d);
    console.info("[luxe] promo code moved off the Luxe pieces", d.title);
  }
}

export function startLuxeLoop(): void {
  if (["0", "off", "false", "no"].includes(String(process.env.LUXE_WATCH ?? "").trim().toLowerCase())) {
    console.info("[luxe] off (LUXE_WATCH=0)");
    return;
  }
  const run = async () => {
    const there = await fs.stat(LUXE_SESSION_FILE).catch(() => null);
    for (const step of there ? [orderTick, promoTick, watchTick] : []) {
      try {
        await step(new Date());
      } catch (err) {
        console.error(`[luxe] ${step.name}`, words(err));
      }
    }
    setTimeout(() => void run(), TICK_MS).unref?.();
  };
  console.info("[luxe] loop start (every piece read at the supplier each 6 h when .data/luxe-session.json exists)");
  setTimeout(() => void run(), 4 * 60_000).unref?.();
}
