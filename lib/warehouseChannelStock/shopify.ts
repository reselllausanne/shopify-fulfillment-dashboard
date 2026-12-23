import { gtinForms, tableExists, type Query } from "./load";
import { gtinKey } from "./plan";
import type { Exec } from "./mirror";
import { shopifyMirrorBatch, warehouseShopifyMirrorMode, type MirrorMode } from "./config";
import { resolveInStockFixedPrice } from "@/shopify/inventory/inStockFixedPrice";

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
 * `batch` variants per pass. A Bussigny quantity Shopify shows for a barcode the warehouse does not know is an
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
};

export type ShopifyChange = {
  target: ShopifyTarget;
  variant: ResolvedVariant;
  /** What Shopify was last told, null when never. */
  before: Pick<ListingState, "qty" | "priceChf" | "owner" | "delivery48h"> | null;
  /** The variant price must be written (a validated price appeared or moved). */
  setPrice: boolean;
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

/** Pairs leaving first (a sold pair must stop showing before a new one starts), then by barcode: the order never depends on the read. */
export function orderChanges(changes: ShopifyChange[]): ShopifyChange[] {
  const drop = (c: ShopifyChange) => (c.before?.qty ?? 0) > c.target.qty;
  return [...changes].sort((a, b) => Number(drop(b)) - Number(drop(a)) || a.target.gtinKey.localeCompare(b.target.gtinKey));
}

/** A failed barcode is retried at once twice, then once an hour: a broken variant must not eat every pass. */
export function retryDue(s: ListingState, now: number): boolean {
  if (s.attempts < 3) return true;
  const last = s.pushedAt || s.resolvedAt;
  return !last || now - Date.parse(last.replace(" ", "T") + (last.endsWith("Z") ? "" : "Z")) > 60 * 60_000;
}

/** A barcode Shopify did not know is asked again once a day: a product may have been created meanwhile. */
export function resolveDue(s: ListingState | undefined, now: number): boolean {
  if (!s) return true;
  if (s.variantId && s.inventoryItemId) return false;
  if (!s.resolvedAt) return true;
  const at = Date.parse(s.resolvedAt.replace(" ", "T") + (s.resolvedAt.endsWith("Z") ? "" : "Z"));
  return !Number.isFinite(at) || now - at > 24 * 60 * 60_000;
}

export async function runWarehouseShopifyLeg(deps: {
  q: Query;
  exec: Exec;
  shop: ShopifyWriter;
  bussignyLocationId: string;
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
    const orphanVariants = new Map<string, ResolvedVariant>();
    for (const b of bussigny) {
      const k = b.gtin ? gtinKey(b.gtin) : "";
      if (!k || targets.has(k)) continue;
      targets.set(k, { gtinKey: k, gtin: String(b.gtin), name: "", sizeLabel: null, qty: 0, priceChf: null, owner: null, orphan: true });
      orphanVariants.set(k, { variantId: String(b.variantId), productId: "", inventoryItemId: String(b.inventoryItemId) });
      report.orphans += 1;
    }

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
    const toResolve = [...targets.values()].filter((t) => !orphanVariants.has(t.gtinKey) && resolveDue(states.get(t.gtinKey), now()));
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
          resolvedAt: new Date(now()).toISOString(), qty: prev?.qty ?? null, priceChf: prev?.priceChf ?? null, owner: prev?.owner ?? null,
          delivery48h: prev?.delivery48h ?? false, pushedAt: prev?.pushedAt ?? null, lastError: prev?.lastError ?? null, attempts: prev?.attempts ?? 0,
        });
      }
    }
    for (const s of states.values()) {
      if (s.resolveError === "NOT_ON_SHOPIFY" && targets.get(s.gtinKey) && !toResolve.some((t) => t.gtinKey === s.gtinKey)) report.notOnShopify += 1;
      if (s.resolveError === "AMBIGUOUS" && targets.get(s.gtinKey) && !toResolve.some((t) => t.gtinKey === s.gtinKey)) report.ambiguous += 1;
    }

    // 3. The differences.
    const changes: ShopifyChange[] = [];
    for (const t of targets.values()) {
      const s = states.get(t.gtinKey) ?? null;
      const variant = orphanVariants.get(t.gtinKey) ?? (s?.variantId && s.inventoryItemId ? { variantId: s.variantId, productId: s.productId ?? "", inventoryItemId: s.inventoryItemId } : null);
      if (!variant) continue;
      const before = s && s.qty != null ? { qty: s.qty, priceChf: s.priceChf, owner: s.owner, delivery48h: s.delivery48h } : null;
      // Only downwards: a count below the warehouse's may be a sale in flight, never pushed back up from here.
      const excess = (shopAvailable.get(variant.variantId) ?? 0) > t.qty;
      if (!t.orphan && !needsPush(t, before)) {
        if (!excess) continue;
        report.excess = (report.excess ?? 0) + 1;
      }
      if (s && s.lastError && !retryDue(s, now())) continue;
      const setPrice = t.qty > 0 && t.priceChf != null && !sameMoney(before?.priceChf ?? null, t.priceChf) && !siteKeepsOwnPrice(t, variant.productId);
      changes.push({ target: t, variant, before, setPrice });
    }
    report.pending = changes.length;
    const ordered = orderChanges(changes);
    report.sample = ordered.slice(0, 20).map((c) => ({ gtin: c.target.gtin, name: c.target.name, qty: c.target.qty, before: c.before?.qty ?? null, price: c.target.qty > 0 ? c.target.priceChf : null, owner: c.target.qty > 0 ? c.target.owner : null }));

    // Strays: Bussigny stock on a variant no warehouse barcode resolves to (no barcode, or a second page of the barcode).
    const owned = new Set<string>();
    for (const st of states.values()) if (st.variantId && targets.has(st.gtinKey)) owned.add(st.variantId);
    for (const v of orphanVariants.values()) owned.add(v.variantId);
    const strays = bussigny.filter((b) => Number(b.available) > 0 && !owned.has(String(b.variantId)) && b.inventoryItemId);
    report.strays = strays.length;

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
        await deps.exec(RECORD_PUSH_SQL, [c.target.gtinKey, c.target.qty, c.target.qty > 0 ? c.target.priceChf : null, c.target.qty > 0 ? c.target.owner : null, c.target.qty > 0]);
        report.applied += 1;
        if (c.variant.productId) products.add(c.variant.productId);
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
        report.failed += 1;
        if (report.errors.length < 10) report.errors.push(`${c.target.gtin}: ${message}`);
        if (states.has(c.target.gtinKey)) await deps.exec(RECORD_FAILURE_SQL, [c.target.gtinKey, message]).catch(() => undefined);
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
