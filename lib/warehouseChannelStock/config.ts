/**
 * Warehouse stock → Galaxus feed ("le stock de l'entrepôt est le nouveau verrou", 2026-12-07).
 *
 * One switch, three positions:
 *
 *   WAREHOUSE_GALAXUS_MIRROR   unset / 0   off: nothing runs, nothing is read (the state at merge time)
 *                              shadow      the worker writes the table WarehouseChannelStock, nothing reads it:
 *                                          the feed, the buyer and Galaxus see no change
 *                              1 / live    the Galaxus stock and price exports read the table, a change is pushed
 *                                          to the feed queue, the automatic buyer treats those pairs as owned —
 *                                          only with WAREHOUSE_SHIP_LIVE=1 too; otherwise it runs as « shadow »
 *
 * Details (all optional):
 *   WAREHOUSE_GALAXUS_MIRROR_MS            tick interval, default 2 min, never under 1 min
 *   WAREHOUSE_GALAXUS_MIRROR_COMBINE       replace (default) | max | add: what the feed publishes for a barcode
 *                                          the Shopify location « Warehouse Bussigny » also counts
 *   WAREHOUSE_GALAXUS_MIRROR_48H           0 = publish the quantity without the 2-day route
 *   WAREHOUSE_GALAXUS_MIRROR_MAX_AGE_MIN   the feed ignores a table the worker has not refreshed for this long (30)
 *   WAREHOUSE_GALAXUS_MIRROR_PUSH          0 = write the table, let the next scheduled feed carry it
 *   WAREHOUSE_GALAXUS_MIRROR_STRICT_SALE_RIGHT  1 = an own pair also needs « Vente autorisée »
 *   WAREHOUSE_GALAXUS_MIRROR_SITES         site codes whose pairs ship in 2 days (empty = every site)
 */

export type MirrorMode = "off" | "shadow" | "live";
export type CombineMode = "replace" | "max" | "add";

type Env = Record<string, string | undefined>;

const word = (env: Env, name: string) => String(env[name] ?? "").trim().toLowerCase();

const ON = ["1", "true", "yes", "on"];

/**
 * « live » also needs WAREHOUSE_SHIP_LIVE (belt and braces with the warehouse « mode à blanc »,
 * docs/warehouse/SHADOW-MODE.md): without it a « live » mirror runs as « shadow » (table written, nothing published).
 */
export function warehouseGalaxusMirrorMode(env: Env = process.env): MirrorMode {
  const v = word(env, "WAREHOUSE_GALAXUS_MIRROR");
  if (v === "shadow") return "shadow";
  if ([...ON, "live"].includes(v)) return ON.includes(word(env, "WAREHOUSE_SHIP_LIVE")) ? "live" : "shadow";
  return "off";
}

/** The feed, the buyer guard and the push only move in this position. */
export function isWarehouseGalaxusMirrorLive(env: Env = process.env): boolean {
  return warehouseGalaxusMirrorMode(env) === "live";
}

export function mirrorCombineMode(env: Env = process.env): CombineMode {
  const v = word(env, "WAREHOUSE_GALAXUS_MIRROR_COMBINE");
  return v === "max" || v === "add" ? v : "replace";
}

export function mirror48hEnabled(env: Env = process.env): boolean {
  return !["0", "false", "no", "off"].includes(word(env, "WAREHOUSE_GALAXUS_MIRROR_48H"));
}

export function mirrorPushEnabled(env: Env = process.env): boolean {
  return !["0", "false", "no", "off"].includes(word(env, "WAREHOUSE_GALAXUS_MIRROR_PUSH"));
}

export function mirrorIntervalMs(env: Env = process.env): number {
  return Math.max(Number(env.WAREHOUSE_GALAXUS_MIRROR_MS ?? 2 * 60_000) || 0, 60_000);
}

export function mirrorMaxAgeMs(env: Env = process.env): number {
  const min = Number(env.WAREHOUSE_GALAXUS_MIRROR_MAX_AGE_MIN ?? 30);
  return (Number.isFinite(min) && min >= 5 ? min : 30) * 60_000;
}

export type SellablePolicy = {
  /** An own pair needs the sale right too (default: checked and not blocked is enough, as on the shipping screen). */
  strictSaleRight: boolean;
  /** Upper-case site codes; empty = every site. */
  sites: string[];
};

export function mirrorSellablePolicy(env: Env = process.env): SellablePolicy {
  return {
    strictSaleRight: ["1", "true", "yes", "on"].includes(word(env, "WAREHOUSE_GALAXUS_MIRROR_STRICT_SALE_RIGHT")),
    sites: String(env.WAREHOUSE_GALAXUS_MIRROR_SITES ?? "")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  };
}

/**
 * Warehouse stock → Shopify (the « Warehouse Bussigny » location, the 48 h flag, the pair's price, its owner).
 *
 *   WAREHOUSE_SHOPIFY_MIRROR   unset / 0   off
 *                              shadow      the differences are computed and reported (heartbeat row « shopify »),
 *                                          Shopify is only read (which variant carries which barcode)
 *                              1 / live    Shopify is written — only with WAREHOUSE_SHIP_LIVE=1 too, else « shadow »
 *   WAREHOUSE_SHOPIFY_MIRROR_BATCH   variants written per pass (default 60, 1–500): the first pass after a reset
 *                                    spreads over a few ticks instead of one burst
 */
export function warehouseShopifyMirrorMode(env: Env = process.env): MirrorMode {
  const v = word(env, "WAREHOUSE_SHOPIFY_MIRROR");
  if (v === "shadow") return "shadow";
  if ([...ON, "live"].includes(v)) return ON.includes(word(env, "WAREHOUSE_SHIP_LIVE")) ? "live" : "shadow";
  return "off";
}

export function shopifyMirrorBatch(env: Env = process.env): number {
  const n = Number(env.WAREHOUSE_SHOPIFY_MIRROR_BATCH ?? 60);
  return Number.isFinite(n) && n >= 1 ? Math.min(500, Math.trunc(n)) : 60;
}
