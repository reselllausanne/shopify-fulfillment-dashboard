import { gtinForms, tableExists, type Query } from "./load";
import { gtinKey } from "./plan";
import type { Exec } from "./mirror";
import { shopifyMirrorBatch, warehouseShopifyMirrorMode, type MirrorMode } from "./config";
import { resolveInStockFixedPrice } from "@/shopify/inventory/inStockFixedPrice";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";

/**
 * Warehouse stock → Shopify, the second leg of the mirror. It reads what the first leg wrote (WarehouseChannelStock:
 * per barcode, the pairs that may sell, the price of the next one, its owner) and makes Shopify say the same:
 *
 *   - quantity at the « Warehouse Bussigny » location = qty (the Chemin dropship pool is zeroed while a pair is here,
 *     the site's own invariant: owned stock never shares checkout with a dropship quantity);
 *   - variant metafields: custom.delivery_48h = qty > 0 (the storefront's « Livraison 48 h »), custom.price_locked =
 *     a pair with a validated price is here (the StockX repricer leaves it alone), custom.stock_owner = OWN / NER / TONY;
 *   - the variant price = the pair's validated price, when it has one; otherwise the repricer's StockX price stands;
 *     never for a product whose site price is set elsewhere (siteKeepsOwnPrice): the warehouse price then goes to
 *     Galaxus only;
 *   - when the last pair leaves (sold, reserved, withdrawn): qty 0, 48 h off, lock off, owner cleared — the repricer
 *     then puts the StockX price and the Website stock back within its next run.
 *
 * It keeps its own state (WarehouseShopifyListing: which variant carries which barcode, what Shopify was last told),
 * so each pass is a full reconciliation of the table against that state; only the differences reach Shopify, at most
 * `batch` variants per pass. Once an hour it also reads back what Shopify really shows of the sizes on the shelf and
 * tells again whatever something else undid. A Bussigny quantity Shopify shows for a barcode the warehouse does not know is an
 * orphan: it is set to zero (the warehouse is the only source of that location, owner 2026-12-19).
 *
 * Nothing here talks to Shopify directly: `ShopifyWriter` is given by the caller (loop.ts), tests give a fake.
 */

export type ShopifyTarget = {
  gtinKey: string;
  gtin: string;
  name: string;
  sizeLabel: string | null;
  qty: number;
  /** Validated price of the next pair; null = the catalogue (StockX) price stands. */
  priceChf: number | null;
  /** OWN or the depositor key; null when nothing sells. */
  owner: string | null;
  /** A Bussigny quantity for a barcode the warehouse does not know: to be zeroed, never priced. */
  orphan?: boolean;
};

export type ListingState = {
  gtinKey: string;
  gtin: string;
  variantId: string | null;
  productId: string | null;
  inventoryItemId: string | null;
  resolveError: string | null;
  resolvedAt: string | null;
  qty: number | null;
  priceChf: number | null;
  owner: string | null;
  delivery48h: boolean;
  pushedAt: string | null;
  lastError: string | null;
  attempts: number;
};

export type ResolvedVariant = { variantId: string; productId: string; inventoryItemId: string };

export type ShopifyWriter = {
  /** Which variant carries this barcode (any spelling). `error` for none or several. */
  resolveVariant(gtin: string): Promise<ResolvedVariant | { error: "NOT_ON_SHOPIFY" | "AMBIGUOUS" }>;
  /** One barcode made right on Shopify: quantity, Chemin pool, flags, price, mirror rows. Throws on failure. */
  apply(change: ShopifyChange): Promise<void>;
  /** Product-level « physical in stock » flag for the products touched, from the mirror rows. */
  syncProducts(productIds: string[]): Promise<void>;
  /**
   * A Bussigny quantity no barcode of the warehouse stands behind — a variant without a barcode, or a second page of a
   * barcode the warehouse publishes on another one — set to 0 (mirror row included). Throws on failure.
   */
  zeroBussigny?(v: { variantId: string; inventoryItemId: string }): Promise<void>;
  /** What Shopify really shows of these variants (absent = the variant is gone). */
  readVariants?(variantIds: string[]): Promise<Map<string, ShownVariant>>;
  /** A count below zero at another place hides our pair from the site (the shop adds every place up): back to 0. */
  clearNegative?(inventoryItemId: string, locationIds: string[]): Promise<void>;
};

export type ShownVariant = {
  price: number | null;
  priceLocked: boolean;
  delivery48h: boolean;
  owner: string | null;
  /** Quantity still offered from the dropship pool (Chemin): 0 while a pair of ours is here. */
  dropship: number;
  /** Other places counted below zero. */
  negativeAt: string[];
};

export type ShopifyChange = {
  target: ShopifyTarget;
  variant: ResolvedVariant;
  /** What Shopify was last told, null when never. */
  before: Pick<ListingState, "qty" | "priceChf" | "owner" | "delivery48h"> | null;
  /** The variant price must be written (a validated price appeared or moved). */
  setPrice: boolean;
  /**
   * Every warehouse barcode carried by this variant (an EU and a US code of one size often land on one page). The
   * variant is written once, with their summed quantity, and each of them records that push.
   */
  members?: string[];
};

export type ShopifyLegReport = {
  mode: MirrorMode;
  skipped?: string;
  targets: number;
  orphans: number;
  /** Bussigny quantities with no warehouse barcode behind them (no barcode, or a duplicate page): set to 0. */
  strays?: number;
  /** Barcodes the warehouse knows whose Bussigny count on Shopify was above the warehouse's: pushed again. */
  excess?: number;
  /** Read-back passes only: variants whose price, lock, 48 h flag or owner on Shopify were not ours any more: told again. */
  drifted?: number;
  /** Read-back passes only: variants hidden by a count below zero at another place, corrected. */
  unhidden?: number;
  resolvedNow: number;
  notOnShopify: number;
  ambiguous: number;
  /** Barcodes whose Shopify state differs from the table (before this pass's writes). */
  pending: number;
  applied: number;
  failed: number;
  sample: { gtin: string; name: string; qty: number; before: number | null; price: number | null; owner: string | null }[];
  errors: string[];
  ms: number;
};

const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;

const TARGETS_SQL = `
  SELECT "gtinKey", "gtin", "name", "sizeLabel", "qty", "priceChf"::float8 AS "priceChf", "nextOwner"
  FROM "WarehouseChannelStock"`;

const STATES_SQL = `
  SELECT "gtinKey", "gtin", "variantId", "productId", "inventoryItemId", "resolveError", "resolvedAt"::text AS "resolvedAt",
         "qty", "priceChf"::float8 AS "priceChf", "owner", "delivery48h", "pushedAt"::text AS "pushedAt", "lastError", "attempts"
  FROM "WarehouseShopifyListing"`;

/** Bussigny quantities Shopify shows today (the location mirror), by barcode. */
const BUSSIGNY_SQL = `
  SELECT s."gtin", s."shopifyVariantId" AS "variantId", s."inventoryItemId", sum(s."available")::int AS "available"
  FROM "ShopifyVariantLocationStock" s
  WHERE s."locationId" = $1 AND s."available" > 0
  GROUP BY 1, 2, 3`;

/** The variant of a barcode, from what this database already knows of Shopify (no API call). */
const KNOWN_VARIANTS_SQL = `
  SELECT "gtin", "variantId", "productId", "inventoryItemId" FROM (
    SELECT s."gtin", s."shopifyVariantId" AS "variantId", NULL::text AS "productId", s."inventoryItemId", 1 AS rank
    FROM "ShopifyVariantLocationStock" s WHERE s."gtin" = ANY($1::text[])
    UNION ALL
    SELECT c."gtin", c."externalVariantId", c."externalProductId", c."externalInventoryItemId", 2
    FROM "ChannelListingState" c WHERE c."channel"::text = 'SHOPIFY' AND c."gtin" = ANY($1::text[]) AND c."externalVariantId" IS NOT NULL
  ) k ORDER BY rank`;

const UPSERT_RESOLUTION_SQL = `
  INSERT INTO "WarehouseShopifyListing" ("gtinKey", "gtin", "variantId", "productId", "inventoryItemId", "resolveError", "resolvedAt", "updatedAt")
  SELECT r."gtinKey", r."gtin", r."variantId", r."productId", r."inventoryItemId", r."resolveError", ${UTC_NOW}, ${UTC_NOW}
  FROM jsonb_to_recordset($1::jsonb) AS r("gtinKey" text, "gtin" text, "variantId" text, "productId" text, "inventoryItemId" text, "resolveError" text)
  ON CONFLICT ("gtinKey") DO UPDATE SET
    "gtin" = excluded."gtin", "variantId" = excluded."variantId", "productId" = excluded."productId", "inventoryItemId" = excluded."inventoryItemId",
    "resolveError" = excluded."resolveError", "resolvedAt" = excluded."resolvedAt", "updatedAt" = excluded."updatedAt"`;

const RECORD_PUSH_SQL = `
  UPDATE "WarehouseShopifyListing" SET
    "qty" = $2::int, "priceChf" = $3::numeric, "owner" = $4::text, "delivery48h" = $5::boolean,
    "pushedAt" = ${UTC_NOW}, "lastError" = NULL, "attempts" = 0, "updatedAt" = ${UTC_NOW}
  WHERE "gtinKey" = $1`;

const RECORD_FAILURE_SQL = `
  UPDATE "WarehouseShopifyListing" SET "lastError" = $2::text, "attempts" = "attempts" + 1, "updatedAt" = ${UTC_NOW}
  WHERE "gtinKey" = $1`;

/** Shopify no longer shows what it was told: everything about these barcodes is told again. */
const FORGET_SQL = `
  UPDATE "WarehouseShopifyListing" SET "qty" = NULL, "priceChf" = NULL, "updatedAt" = ${UTC_NOW}
  WHERE "gtinKey" = ANY($1::text[])`;

const HEARTBEAT_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('shopify', ${UTC_NOW}, CASE WHEN $1::text IS NULL THEN ${UTC_NOW} ELSE NULL END, $1::text, $2::jsonb, ${UTC_NOW})
  ON CONFLICT ("id") DO UPDATE SET
    "lastRunAt" = excluded."lastRunAt",
    "lastOkAt" = CASE WHEN $1::text IS NULL THEN excluded."lastRunAt" ELSE "WarehouseChannelStockMeta"."lastOkAt" END,
    "lastError" = excluded."lastError", "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

const sameMoney = (a: number | null, b: number | null) => (a == null || b == null ? a == b : Math.abs(a - b) < 0.005);

/**
 * The site keeps its own price, the warehouse price is for Galaxus only (owner 2026-12-22: Essentials 69 on Galaxus,
 * 129 on the site): a product of a fixed site-price lane (shopify/inventory/inStockFixedPrice, sellChf) and every
 * Fear of God Essentials piece. The quantity, the 48 h flag and the owner are still written.
 */
export function siteKeepsOwnPrice(t: Pick<ShopifyTarget, "name" | "gtin">, productId: string | null | undefined): boolean {
  if (/\bfear of god essentials\b|^essentials\b/i.test(t.name ?? "")) return true;
  return resolveInStockFixedPrice({ productId: productId ?? null, title: t.name ?? null, gtin: t.gtin })?.sellChf != null;
}

/** Shopify must be told when the quantity, the 48 h flag, the price in force or the owner differ from what it was last told. */
export function needsPush(t: ShopifyTarget, s: Pick<ListingState, "qty" | "priceChf" | "owner" | "delivery48h"> | null): boolean {
  if (!s || s.qty == null) return true;
  if (s.qty !== t.qty) return true;
  if (s.delivery48h !== t.qty > 0) return true;
  if (!sameMoney(s.priceChf, t.qty > 0 ? t.priceChf : null)) return true;
  return (s.owner ?? null) !== (t.qty > 0 ? t.owner : null);
}

/**
 * What Shopify shows of a size we hold, against what it must show. « Told once » is not « still true »: on 2026-12-28
 * 16 sizes, NER pairs mostly, had been back at the StockX price for a week (a Samba at 196 instead of 88.89) after
 * another job undid the push of 12-21.
 */
export function shownDrift(t: Pick<ShopifyTarget, "name" | "gtin" | "priceChf" | "owner">, productId: string | null, variantId: string, shown: ShownVariant): string[] {
  const out: string[] = [];
  if (!shown.delivery48h) out.push("48 h");
  if ((shown.owner ?? null) !== (t.owner ?? null)) out.push("propriétaire");
  if (shown.priceLocked !== (t.priceChf != null)) out.push("verrou du prix");
  if (shown.dropship > 0) out.push("stock StockX ouvert");
  if (t.priceChf != null && !sameMoney(shown.price, t.priceChf) && !siteKeepsOwnPrice(t, productId) && !isAdminOnlyShopifyVariant(variantId, productId)) out.push("prix");
  return out;
}

/** Pairs leaving first (a sold pair must stop showing before a new one starts), then by barcode: the order never depends on the read. */
export function orderChanges(changes: ShopifyChange[]): ShopifyChange[] {
  const drop = (c: ShopifyChange) => (c.before?.qty ?? 0) > c.target.qty;
  return [...changes].sort((a, b) => Number(drop(b)) - Number(drop(a)) || a.target.gtinKey.localeCompare(b.target.gtinKey));
}

/** The barcode that speaks for a variant several of ours land on: the one with pairs, then the one with a price. */
const leadOf = (members: ShopifyTarget[]): ShopifyTarget =>
  [...members].sort((a, b) => b.qty - a.qty || Number(b.priceChf != null) - Number(a.priceChf != null) || a.gtinKey.localeCompare(b.gtinKey))[0];

/** A failed barcode is retried at once twice, then once an hour: a broken variant must not eat every pass. */
export function retryDue(s: ListingState, now: number): boolean {
  if (s.attempts < 3) return true;
  const last = s.pushedAt || s.resolvedAt;
  return !last || now - Date.parse(last.replace(" ", "T") + (last.endsWith("Z") ? "" : "Z")) > 60 * 60_000;
}

/** A barcode Shopify did not know is asked again once a day: a product may have been created meanwhile. */
export function resolveDue(s: ListingState | undefined, now: number): boolean {
  if (!s) return true;
  // Without its page a price cannot be written: asked again, like an unknown barcode.
  if (s.variantId && s.inventoryItemId && s.productId) return false;
  if (!s.resolvedAt) return true;
  const at = Date.parse(s.resolvedAt.replace(" ", "T") + (s.resolvedAt.endsWith("Z") ? "" : "Z"));
  return !Number.isFinite(at) || now - at > 24 * 60 * 60_000;
}

export async function runWarehouseShopifyLeg(deps: {
  q: Query;
  exec: Exec;
  shop: ShopifyWriter;
  bussignyLocationId: string;
  /** Also compare with what Shopify really shows (an hourly pass). */
  readBack?: boolean;
  env?: Record<string, string | undefined>;
  now?: () => number;
}): Promise<ShopifyLegReport> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const started = now();
  const mode = warehouseShopifyMirrorMode(env);
  const report: ShopifyLegReport = { mode, targets: 0, orphans: 0, resolvedNow: 0, notOnShopify: 0, ambiguous: 0, pending: 0, applied: 0, failed: 0, sample: [], errors: [], ms: 0 };
  const done = () => ({ ...report, ms: now() - started });
  if (mode === "off") return { ...done(), skipped: "switch off" };
  if (!(await tableExists(deps.q, "WarehouseShopifyListing"))) return { ...done(), skipped: "table WarehouseShopifyListing absent: run the migration" };
  if (!(await tableExists(deps.q, "WarehouseChannelStock"))) return { ...done(), skipped: "table WarehouseChannelStock absent" };

  const heartbeat = (error: string | null) => deps.exec(HEARTBEAT_SQL, [error, JSON.stringify({ ...report, ms: now() - started })]);
  try {
    // 1. What the warehouse publishes, and what Shopify was last told.
    const rows = await deps.q<any>(TARGETS_SQL);
    const targets = new Map<string, ShopifyTarget>();
    for (const r of rows) {
      targets.set(String(r.gtinKey), {
        gtinKey: String(r.gtinKey), gtin: String(r.gtin), name: String(r.name ?? ""), sizeLabel: r.sizeLabel ?? null,
        qty: Number(r.qty), priceChf: r.priceChf == null ? null : Number(r.priceChf), owner: r.nextOwner == null ? null : String(r.nextOwner),
      });
    }
    report.targets = targets.size;

    // Orphans: a Bussigny quantity for a barcode the warehouse does not publish. The warehouse is the only source of
    // that location: they go to zero (the 8 lines left from the old flow, and anything typed by hand later).
    const bussigny = await deps.q<{ gtin: string | null; variantId: string; inventoryItemId: string; available: number }>(BUSSIGNY_SQL, [deps.bussignyLocationId]).catch(() => []);
    // What Shopify shows at Bussigny today, by variant: anything above the warehouse count is taken back (2026-12-23:
    // 15 sizes set to 0 on 12-21 were back at 1, e.g. a Crocs nobody remembered; the push-on-change never looked again).
    const shopAvailable = new Map<string, number>();
    for (const b of bussigny) shopAvailable.set(String(b.variantId), (shopAvailable.get(String(b.variantId)) ?? 0) + Number(b.available));

    const states = new Map<string, ListingState>();
    for (const r of await deps.q<any>(STATES_SQL)) {
      states.set(String(r.gtinKey), {
        gtinKey: String(r.gtinKey), gtin: String(r.gtin), variantId: r.variantId ?? null, productId: r.productId ?? null, inventoryItemId: r.inventoryItemId ?? null,
        resolveError: r.resolveError ?? null, resolvedAt: r.resolvedAt ?? null, qty: r.qty == null ? null : Number(r.qty),
        priceChf: r.priceChf == null ? null : Number(r.priceChf), owner: r.owner ?? null, delivery48h: Boolean(r.delivery48h),
        pushedAt: r.pushedAt ?? null, lastError: r.lastError ?? null, attempts: Number(r.attempts ?? 0),
      });
    }

    // 2. Which variant carries each barcode: this database first (location mirror, listing states), then Shopify itself.
    const toResolve = [...targets.values()].filter((t) => resolveDue(states.get(t.gtinKey), now()));
    if (toResolve.length) {
      const known = new Map<string, ResolvedVariant>();
      const forms = gtinForms(toResolve.map((t) => t.gtin));
      const knownRows = await deps.q<{ gtin: string; variantId: string | null; productId: string | null; inventoryItemId: string | null }>(KNOWN_VARIANTS_SQL, [forms]).catch(() => []);
      // Several variants for one barcode in this database = maybe stale rows: Shopify itself is asked (below); only its
      // answer makes a barcode AMBIGUOUS (never written; createMissing settles it by the box's reference).
      const seen = new Map<string, Set<string>>();
      for (const k of knownRows) {
        const key = gtinKey(k.gtin);
        if (!k.variantId) continue;
        const set = seen.get(key) ?? new Set<string>();
        set.add(k.variantId);
        seen.set(key, set);
        if (!known.has(key) && k.inventoryItemId) known.set(key, { variantId: k.variantId, productId: k.productId ?? "", inventoryItemId: k.inventoryItemId });
      }
      const resolutions: { gtinKey: string; gtin: string; variantId: string | null; productId: string | null; inventoryItemId: string | null; resolveError: string | null }[] = [];
      let liveLookups = 0;
      for (const t of toResolve) {
        const dup = (seen.get(t.gtinKey)?.size ?? 0) > 1;
        let found: ResolvedVariant | { error: "NOT_ON_SHOPIFY" | "AMBIGUOUS" } | null = dup ? null : (known.get(t.gtinKey) ?? null);
        // The database knows the variant but not its product (location mirror rows): Shopify is asked once, the answer is kept.
        if (found && !("error" in found) && !found.productId) found = null;
        if (!found && liveLookups < 40) {
          liveLookups += 1;
          found = await deps.shop.resolveVariant(t.gtin).catch((err) => ({ error: `lookup failed: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}` as any }));
        }
        if (!found) continue; // over the per-pass lookup budget: next pass
        if ("error" in found) {
          resolutions.push({ gtinKey: t.gtinKey, gtin: t.gtin, variantId: null, productId: null, inventoryItemId: null, resolveError: found.error });
          if (found.error === "NOT_ON_SHOPIFY") report.notOnShopify += 1;
          else if (found.error === "AMBIGUOUS") report.ambiguous += 1;
        } else {
          resolutions.push({ gtinKey: t.gtinKey, gtin: t.gtin, ...found, resolveError: null });
          report.resolvedNow += 1;
        }
      }
      for (let i = 0; i < resolutions.length; i += 500) await deps.exec(UPSERT_RESOLUTION_SQL, [JSON.stringify(resolutions.slice(i, i + 500))]);
      for (const r of resolutions) {
        const prev = states.get(r.gtinKey);
        states.set(r.gtinKey, {
          gtinKey: r.gtinKey, gtin: r.gtin, variantId: r.variantId, productId: r.productId, inventoryItemId: r.inventoryItemId, resolveError: r.resolveError,
          // The page was not known until now: the price was recorded as told but could not be written.
          resolvedAt: new Date(now()).toISOString(), qty: prev?.qty ?? null, priceChf: prev?.productId || !r.productId ? (prev?.priceChf ?? null) : null, owner: prev?.owner ?? null,
          delivery48h: prev?.delivery48h ?? false, pushedAt: prev?.pushedAt ?? null, lastError: prev?.lastError ?? null, attempts: prev?.attempts ?? 0,
        });
      }
    }
    for (const s of states.values()) {
      if (s.resolveError === "NOT_ON_SHOPIFY" && targets.get(s.gtinKey) && !toResolve.some((t) => t.gtinKey === s.gtinKey)) report.notOnShopify += 1;
      if (s.resolveError === "AMBIGUOUS" && targets.get(s.gtinKey) && !toResolve.some((t) => t.gtinKey === s.gtinKey)) report.ambiguous += 1;
    }

    // 3. Which variant each barcode the warehouse publishes lands on. Several barcodes can share one variant (the
    // EU and the US code of one size, both known to StockX): that variant carries their summed count. Ownership is by
    // variant, never by the barcode Shopify shows: on 12-21 and 12-23 a sibling barcode with no pair took 39 real
    // pairs back to 0 because the page shows the other code.
    const groups = new Map<string, { variant: ResolvedVariant; members: ShopifyTarget[] }>();
    const unresolvedKeys = new Set<string>();
    for (const t of targets.values()) {
      const s = states.get(t.gtinKey);
      if (!s?.variantId || !s.inventoryItemId) {
        unresolvedKeys.add(t.gtinKey);
        continue;
      }
      const g = groups.get(s.variantId) ?? { variant: { variantId: s.variantId, productId: s.productId ?? "", inventoryItemId: s.inventoryItemId }, members: [] };
      if (!g.variant.productId && s.productId) g.variant.productId = s.productId;
      g.members.push(t);
      groups.set(s.variantId, g);
    }

    if (deps.readBack && deps.shop.readVariants && groups.size) {
      const held = [...groups.values()].filter((g) => g.members.some((m) => m.qty > 0));
      const shown = await deps.shop.readVariants(held.map((g) => g.variant.variantId));
      const forget: string[] = [];
      report.drifted = 0;
      report.unhidden = 0;
      for (const { variant, members } of held) {
        const real = shown.get(variant.variantId);
        if (!real) continue;
        const why = shownDrift(leadOf(members), variant.productId || null, variant.variantId, real);
        if (why.length) {
          report.drifted += 1;
          forget.push(...members.map((m) => m.gtinKey));
        }
        if (real.negativeAt.length && mode === "live" && deps.shop.clearNegative) {
          await deps.shop.clearNegative(variant.inventoryItemId, real.negativeAt).then(
            () => (report.unhidden = (report.unhidden ?? 0) + 1),
            (err) => report.errors.push(`${leadOf(members).gtin}: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`)
          );
        }
      }
      if (forget.length) {
        if (mode === "live") await deps.exec(FORGET_SQL, [forget]);
        for (const k of forget) states.set(k, { ...states.get(k)!, qty: null, priceChf: null });
      }
    }

    // Orphans and strays: a Bussigny quantity on a variant no warehouse barcode lands on. With a barcode the warehouse
    // does not know: an orphan (zeroed, its state recorded). Without a barcode, or a barcode the warehouse publishes on
    // another page: a stray (zeroed). A barcode still waiting for its variant is left for the pass that resolves it.
    const orphans: { target: ShopifyTarget; variant: ResolvedVariant }[] = [];
    const strays: { gtin: string | null; variantId: string; inventoryItemId: string; available: number }[] = [];
    const seenLoose = new Set<string>();
    for (const b of bussigny) {
      const variantId = String(b.variantId);
      if (!(Number(b.available) > 0) || groups.has(variantId) || seenLoose.has(variantId)) continue;
      const k = b.gtin ? gtinKey(b.gtin) : "";
      if (k && unresolvedKeys.has(k)) continue;
      seenLoose.add(variantId);
      if (k && !targets.has(k)) {
        orphans.push({
          target: { gtinKey: k, gtin: String(b.gtin), name: "", sizeLabel: null, qty: 0, priceChf: null, owner: null, orphan: true },
          variant: { variantId, productId: "", inventoryItemId: String(b.inventoryItemId) },
        });
      } else if (b.inventoryItemId) {
        strays.push(b);
      }
    }
    report.orphans = orphans.length;
    report.strays = strays.length;

    // The differences, one per variant.
    const changes: ShopifyChange[] = [];
    for (const { variant, members } of groups.values()) {
      const lead = leadOf(members);
      const total = members.reduce((n, m) => n + Math.max(0, m.qty), 0);
      const target: ShopifyTarget = { ...lead, qty: total, owner: total > 0 ? lead.owner : null };
      const beforeOf = (m: ShopifyTarget) => {
        const st = states.get(m.gtinKey);
        return st && st.qty != null ? { qty: st.qty, priceChf: st.priceChf, owner: st.owner, delivery48h: st.delivery48h } : null;
      };
      const before = beforeOf(lead);
      // Only downwards: a count below the warehouse's may be a sale in flight, never pushed back up from here.
      const excess = (shopAvailable.get(variant.variantId) ?? 0) > total;
      if (!members.some((m) => needsPush(target, beforeOf(m)))) {
        if (!excess) continue;
        report.excess = (report.excess ?? 0) + 1;
      }
      const leadState = states.get(lead.gtinKey);
      if (leadState && leadState.lastError && !retryDue(leadState, now())) continue;
      const setPrice = total > 0 && target.priceChf != null && !sameMoney(before?.priceChf ?? null, target.priceChf) && !siteKeepsOwnPrice(target, variant.productId);
      changes.push({ target, variant, before, setPrice, members: members.map((m) => m.gtinKey) });
    }
    for (const o of orphans) changes.push({ target: o.target, variant: o.variant, before: null, setPrice: false });
    report.pending = changes.length;
    const ordered = orderChanges(changes);
    report.sample = ordered.slice(0, 20).map((c) => ({ gtin: c.target.gtin, name: c.target.name, qty: c.target.qty, before: c.before?.qty ?? null, price: c.target.qty > 0 ? c.target.priceChf : null, owner: c.target.qty > 0 ? c.target.owner : null }));

    // 4. Shopify is written in « live » only, a batch per pass; « shadow » stops here with the report.
    if (mode !== "live" || (!ordered.length && !strays.length)) {
      await heartbeat(null);
      return done();
    }
    const batch = ordered.slice(0, shopifyMirrorBatch(env));
    const products = new Set<string>();
    for (const c of batch) {
      try {
        await deps.shop.apply(c);
        // An orphan has no state row yet: its resolution is recorded with the push.
        if (c.target.orphan && !states.has(c.target.gtinKey)) {
          await deps.exec(UPSERT_RESOLUTION_SQL, [JSON.stringify([{ gtinKey: c.target.gtinKey, gtin: c.target.gtin, variantId: c.variant.variantId, productId: c.variant.productId || null, inventoryItemId: c.variant.inventoryItemId, resolveError: null }])]);
        }
        for (const key of c.members ?? [c.target.gtinKey]) {
          await deps.exec(RECORD_PUSH_SQL, [key, c.target.qty, c.target.qty > 0 ? c.target.priceChf : null, c.target.qty > 0 ? c.target.owner : null, c.target.qty > 0]);
        }
        report.applied += 1;
        if (c.variant.productId) products.add(c.variant.productId);
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
        report.failed += 1;
        if (report.errors.length < 10) report.errors.push(`${c.target.gtin}: ${message}`);
        for (const key of c.members ?? [c.target.gtinKey]) {
          if (states.has(key)) await deps.exec(RECORD_FAILURE_SQL, [key, message]).catch(() => undefined);
        }
      }
    }
    if (deps.shop.zeroBussigny) {
      for (const b of strays.slice(0, shopifyMirrorBatch(env))) {
        try {
          await deps.shop.zeroBussigny({ variantId: String(b.variantId), inventoryItemId: String(b.inventoryItemId) });
          report.applied += 1;
        } catch (err) {
          report.failed += 1;
          if (report.errors.length < 10) report.errors.push(`stray ${b.variantId}: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
        }
      }
    }
    if (products.size) await deps.shop.syncProducts([...products]).catch((err) => report.errors.push(`products: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`));
    await heartbeat(report.failed && !report.applied ? `every write failed: ${report.errors[0] ?? "?"}` : null);
    return done();
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
    report.errors.push(message);
    await heartbeat(message).catch(() => undefined);
    return done();
  }
}
