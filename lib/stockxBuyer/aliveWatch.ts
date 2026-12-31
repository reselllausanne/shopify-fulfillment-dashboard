import fs from "node:fs/promises";
import { zurichParts } from "@/lib/alerts/time";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import { HALT_FILE, HEARTBEAT_FILE, OFF_FILE, ON_FILE, readPause, type BuyerPause } from "@/lib/stockxBuyer/ledger";

/**
 * The phone rings when nobody buys: switched off without a person asking, no sign of life, a pause that does not end,
 * or switched off by hand and forgotten. Runs in the ops background worker, so it still speaks when the web container
 * (where the buyer lives) is down. On 2026-12-28 the buyer stayed off for 50 minutes and nothing said so.
 *
 *   on by default      STOCKX_BUYER_ALIVE_WATCH=0 stops it
 *
 * A halt (card, cap, duplicate) rings by itself when it is set: not repeated here.
 */
export const WATCH_TICK_MS = 5 * 60_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
/** A deploy takes 2 to 5 min; the buyer writes its heartbeat every minute, also during a purchase. */
export const SILENT_MS = 20 * MIN;
/** A login takes up to 30 min and the pause ends by itself after 45. */
export const PAUSED_TOO_LONG_MS = 60 * MIN;
export const OFF_BY_HAND_REMIND_MS = 12 * HOUR;

export type BuyerFacts = {
  on: boolean;
  /** Written by `stop`: a person switched it off. */
  offByHand: { at: number; reason: string | null } | null;
  halted: boolean;
  pause: BuyerPause | null;
  /** Last sign of life; null: never. */
  heartbeatAt: number | null;
};

const since = (ms: number) => (ms >= 2 * HOUR ? `${Math.floor(ms / HOUR)} h` : `${Math.max(1, Math.round(ms / MIN))} min`);

/** Pure: what the phone says now, or null when all is well (or a person knows). */
export function buyerDownMessage(f: BuyerFacts, now: number): NtfyMessage | null {
  const silentMs = f.heartbeatAt == null ? Number.POSITIVE_INFINITY : now - f.heartbeatAt;
  const base = { title: "Achats automatiques arrêtés", priority: "high" as const, tags: ["octagonal_sign"] };
  if (!f.on) {
    if (f.offByHand) {
      const age = now - f.offByHand.at;
      if (age < OFF_BY_HAND_REMIND_MS) return null;
      return { ...base, priority: "default", message: `Éteints à la main depuis ${since(age)}${f.offByHand.reason ? ` (${f.offByHand.reason})` : ""}. Les commandes attendent.`, dedupeKey: "buyer-down:by-hand", dedupeTtlMs: 24 * HOUR };
    }
    return { ...base, message: "L'interrupteur est éteint sans qu'une personne l'ait demandé. Rien ne s'achète sur StockX.", dedupeKey: "buyer-down:unknown", dedupeTtlMs: 6 * HOUR };
  }
  if (f.halted) return null;
  if (silentMs <= (f.pause ? PAUSED_TOO_LONG_MS : SILENT_MS)) return null;
  const age = Number.isFinite(silentMs) ? `depuis ${since(silentMs)}` : "depuis le démarrage";
  return f.pause
    ? { ...base, message: `En pause ${age} : la reconnexion à StockX n'aboutit pas. Rien ne s'achète.`, dedupeKey: "buyer-down:paused", dedupeTtlMs: 3 * HOUR }
    : { ...base, message: `Allumés, mais aucun signe de vie ${age}. Rien ne s'achète sur StockX.`, dedupeKey: "buyer-down:silent", dedupeTtlMs: 3 * HOUR };
}

export async function readBuyerFacts(now = Date.now()): Promise<BuyerFacts> {
  const mtime = (f: string) => fs.stat(f).then((s) => s.mtimeMs, () => null);
  const [on, halt, heartbeatAt, pause, off] = await Promise.all([
    mtime(ON_FILE),
    mtime(HALT_FILE),
    mtime(HEARTBEAT_FILE),
    readPause(now),
    fs.readFile(OFF_FILE, "utf8").then((s) => JSON.parse(s) as { at?: string; reason?: string | null }, () => null).catch(() => null),
  ]);
  const at = Date.parse(String(off?.at ?? ""));
  // Just switched on again: the buyer gets its time to start before its old heartbeat counts.
  const alive = on == null ? heartbeatAt : Math.max(heartbeatAt ?? 0, on);
  return { on: on != null, offByHand: Number.isFinite(at) ? { at, reason: off?.reason ?? null } : null, halted: halt != null, pause, heartbeatAt: alive };
}

export function startBuyerAliveWatchLoop(): void {
  if (["0", "off", "false", "no"].includes(String(process.env.STOCKX_BUYER_ALIVE_WATCH ?? "").trim().toLowerCase())) {
    console.info("[buyer-alive] off (STOCKX_BUYER_ALIVE_WATCH=0)");
    return;
  }
  const tick = async () => {
    try {
      const m = buyerDownMessage(await readBuyerFacts(), Date.now());
      if (m) {
        const { notifyNtfy } = await import("@/lib/notify/ntfy");
        const night = zurichParts(new Date()).hour < 7;
        const sent = await notifyNtfy(night ? { ...m, priority: "low" } : m);
        console.warn("[buyer-alive]", m.message, { sent });
      }
    } catch (err) {
      console.error("[buyer-alive] pass failed", err instanceof Error ? err.message : err);
    } finally {
      setTimeout(() => void tick(), WATCH_TICK_MS).unref?.();
    }
  };
  console.info("[buyer-alive] loop start");
  // After a deploy the buyer needs 45 s, plus the start of its browser.
  setTimeout(() => void tick(), 6 * MIN).unref?.();
}
