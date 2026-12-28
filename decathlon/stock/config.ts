import type { MirrorMode } from "@/lib/warehouseChannelStock/config";

/**
 * Warehouse stock → Decathlon (Mirakl), the only way anything goes on sale there.
 *
 *   WAREHOUSE_DECATHLON_MIRROR   unset / 0   off
 *                                shadow      computed and reported (heartbeat row « decathlon »), Mirakl is only read
 *                                1 / live    offers are written; needs WAREHOUSE_SHIP_LIVE=1 like the other legs
 *
 * The old catalogue flows (StockX, partners, scrapers: decathlon/mirakl/sync.ts) stay blocked in code. They lost
 * money in August 2026 by sending a locked site price as the Decathlon price; nothing here reads those prices.
 */
type Env = Record<string, string | undefined>;
const word = (env: Env, name: string) => String(env[name] ?? "").trim().toLowerCase();
const ON = ["1", "true", "yes", "on"];

export function decathlonMirrorMode(env: Env = process.env): MirrorMode {
  const v = word(env, "WAREHOUSE_DECATHLON_MIRROR");
  if (v === "shadow") return "shadow";
  if ([...ON, "live"].includes(v)) return ON.includes(word(env, "WAREHOUSE_SHIP_LIVE")) ? "live" : "shadow";
  return "off";
}

/** Orders read, then stock and price pushed: Mirakl asks for no more than one offer import a minute. */
export const DECATHLON_PASS_MS = 5 * 60_000;
/** The offers really online are read back this often: what Decathlon shows is the truth, our copy is not. */
export const DECATHLON_TRUTH_MS = 60 * 60_000;
export const DECATHLON_RETURNS_MS = 30 * 60_000;
/** A warehouse count older than this is not published. */
export const DECATHLON_STOCK_MAX_AGE_MS = 30 * 60_000;
/** Pairs on the shelf leave within two working days, like the 48 h of the shop. The shop default at Decathlon is 14. */
export const DECATHLON_LEAD_TIME_DAYS = 2;
/** The whole payout log is recomputed this often. */
export const DECATHLON_PAYOUT_MS = 6 * 3_600_000;
/** Decathlon reopened with warehouse stock only: the payout checks start here, older sales were settled by hand. */
export const DECATHLON_REOPENED_AT = "2026-12-28T00:00:00Z";
