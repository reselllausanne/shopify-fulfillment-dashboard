/**
 * STX feed gate — zero-schema policy filter for the Galaxus feed.
 *
 * Two layers, matching the existing WEL Pokémon precedent:
 *
 *  1. Row-level guard in `accumulateBestCandidates` (galaxus/exports/gtinSelection.ts)
 *     drops STX rows during the live rebuild path so the snapshot never ingests them.
 *
 *  2. ProviderKey set in `runFeedUpload` (galaxus/ops/runFeedUpload.ts) filters
 *     already-generated CSVs so a stale snapshot cannot leak gated rows back into
 *     the feed after policy changes.
 *
 * Rules (STX only, ignored for every other supplier):
 *  - HARD_CAP           : price ≥ STX_HARD_CAP_CHF (10 000) → omit, all buckets.
 *  - NONFOCUS_OVER_500  : price > 500 AND bucket == MAINSTREAM → omit.
 *                         Bucket LUXURY_KEEP / FOCUS are exempt.
 *  - ABERRANT_OVERRIDE  : providerKey listed in `stxAberrantOverrides.json`.
 *                         Semi-automated, hand-curated after running the detector.
 *
 * A StockX key that carries our own warehouse pairs (lib/warehouseCatalog: an old record Galaxus already knows) is
 * published at OUR price while the pairs last, not at the StockX one: NONFOCUS_OVER_500 is lifted for it as long as
 * our pairs are on the shelf at no more than 500 CHF (`loadWarehouseCarriedStxKeys`). HARD_CAP and overrides still apply.
 */

import { feedGateKeysCacheMs, memoizeAsyncWithTtl } from "@/galaxus/exports/ttlMemo";
import { prisma } from "@/app/lib/prisma";
import { parseSupplierKeyFromVariantId } from "@/galaxus/exports/supplierKey";
import {
  classifyStxBrand,
  STX_HARD_CAP_CHF,
} from "@/galaxus/exports/stxBrandBuckets";
import { galaxusStxFeedGateExemptProviderKeys } from "@/galaxus/exports/galaxusAssortmentExceptions";
import aberrantOverrides from "@/galaxus/exports/stxAberrantOverrides.json";

export const STX_NONFOCUS_MAX_CHF = 500;

export type StxFeedGateReason =
  | "HARD_CAP_10K"
  | "NONFOCUS_OVER_500"
  | "ABERRANT_OVERRIDE";

type OverridesFile = {
  entries?: Array<{ providerKey?: string | null; reason?: string | null }>;
};

function loadAberrantOverrideSet(): Set<string> {
  const file = aberrantOverrides as OverridesFile;
  const set = new Set<string>();
  for (const entry of file.entries ?? []) {
    const key = String(entry?.providerKey ?? "").trim();
    if (key) set.add(key);
  }
  return set;
}

/** Cached at module load — JSON is committed, changes require a redeploy. */
const ABERRANT_OVERRIDE_KEYS: ReadonlySet<string> = loadAberrantOverrideSet();
const STX_FEED_GATE_EXEMPT_KEYS: ReadonlySet<string> = galaxusStxFeedGateExemptProviderKeys();

export function isStxSupplierKey(input: {
  supplierKey?: string | null;
  providerKey?: string | null;
  supplierVariantId?: string | null;
}): boolean {
  const rawSupplier = String(input.supplierKey ?? "").trim().toLowerCase();
  if (rawSupplier === "stx") return true;

  const fromVariant = parseSupplierKeyFromVariantId(input.supplierVariantId ?? null);
  if (fromVariant === "stx") return true;

  const provider = String(input.providerKey ?? "").trim().toUpperCase();
  return provider.startsWith("STX_");
}

/**
 * Row-level decision. Called during live feed rebuild for every STX candidate.
 * Non-STX rows return { omit: false } unconditionally.
 */
export function shouldOmitStxFromGalaxusFeed(input: {
  supplierKey?: string | null;
  providerKey?: string | null;
  supplierVariantId?: string | null;
  supplierBrand?: string | null;
  price?: number | string | null;
  /** StockX keys carrying our warehouse pairs (`loadWarehouseCarriedStxKeys`): the over-500 rule does not apply. */
  warehouseCarriedKeys?: ReadonlySet<string> | null;
}): { omit: boolean; reason?: StxFeedGateReason } {
  if (!isStxSupplierKey(input)) return { omit: false };

  const providerKey = String(input.providerKey ?? "").trim();
  if (providerKey && ABERRANT_OVERRIDE_KEYS.has(providerKey)) {
    return { omit: true, reason: "ABERRANT_OVERRIDE" };
  }

  const priceNum =
    typeof input.price === "number"
      ? input.price
      : Number(String(input.price ?? "").replace(/,/g, ""));

  if (Number.isFinite(priceNum) && priceNum >= STX_HARD_CAP_CHF) {
    return { omit: true, reason: "HARD_CAP_10K" };
  }

  if (
    Number.isFinite(priceNum) &&
    priceNum > STX_NONFOCUS_MAX_CHF &&
    classifyStxBrand(input.supplierBrand) === "MAINSTREAM" &&
    !(providerKey && STX_FEED_GATE_EXEMPT_KEYS.has(providerKey.toUpperCase())) &&
    !(providerKey && input.warehouseCarriedKeys?.has(providerKey))
  ) {
    return { omit: true, reason: "NONFOCUS_OVER_500" };
  }

  return { omit: false };
}

/**
 * Feed-upload safety net. Returns the union of providerKeys that must be filtered
 * out of any CSV before upload — belt-and-braces for stale snapshots that predate
 * the row-level guard.
 *
 * Served by the partial index "SupplierVariant_stx_over500_idx" (STX rows priced above
 * STX_NONFOCUS_MAX_CHF, ~70k of 1M): index-only scan, ~80 ms instead of a 3 GB seq scan.
 * The index predicate hard-codes 500: lowering STX_NONFOCUS_MAX_CHF below it stays correct
 * but falls back to the seq scan until the index is rebuilt.
 */
export async function loadStxFeedGateProviderKeys(): Promise<Set<string>> {
  // Callers add to / iterate the set: hand out a copy, keep the memoized one intact.
  const keys = new Set(await stxFeedGateKeysMemo.get());
  // Read fresh each time (small table): the lift ends with the last pair, not ten minutes later.
  for (const key of await loadWarehouseCarriedStxKeys()) keys.delete(key);
  return keys;
}

/**
 * StockX keys that carry our own pairs on Galaxus, and whose StockX price is therefore not the one Galaxus gets:
 * the barcode rides on this old StockX record (WarehouseGalaxusStatus LIVE, liveKey STX_), pairs are on the shelf
 * (WarehouseChannelStock.qty > 0) and our price is at most STX_NONFOCUS_MAX_CHF. Hard cap (StockX price) and
 * hand-curated overrides are left out, so only the over-500 rule is lifted. An unreadable table gives an empty set.
 */
export async function loadWarehouseCarriedStxKeys(): Promise<Set<string>> {
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ liveKey: string | null }>>(
      `
      SELECT s."liveKey"
      FROM "WarehouseGalaxusStatus" s
      JOIN "WarehouseChannelStock" w ON w."gtinKey" = s."gtinKey"
      JOIN "SupplierVariant" sv ON sv."providerKey" = s."liveKey"
      WHERE s."state" = 'LIVE'
        AND s."liveKey" LIKE 'STX\\_%'
        AND w."qty" > 0
        AND w."priceChf" > 0
        AND w."priceChf" <= $1
        AND sv.price < $2
      `,
      STX_NONFOCUS_MAX_CHF,
      STX_HARD_CAP_CHF
    );
    const keys = new Set<string>();
    for (const row of rows) {
      const key = String(row.liveKey ?? "").trim();
      if (key && !ABERRANT_OVERRIDE_KEYS.has(key)) keys.add(key);
    }
    return keys;
  } catch (err: any) {
    console.warn("[stx-feed-gate] warehouse carried keys unreadable, over-500 rule applies to all", err?.message ?? err);
    return new Set();
  }
}

/** Test helper. */
export function __resetStxFeedGateKeysCache() {
  stxFeedGateKeysMemo.reset();
}

/**
 * Every feed upload asks for this set; it is reused for a few minutes inside the worker
 * (GALAXUS_FEED_GATE_KEYS_CACHE_MS, default 10 min, 0 = off). The query itself is cheap
 * since "SupplierVariant_stx_over500_idx" (it used to seq-scan ~3 GB, 12-60 s per call).
 */
const stxFeedGateKeysMemo = memoizeAsyncWithTtl(queryStxFeedGateProviderKeys, feedGateKeysCacheMs);

async function queryStxFeedGateProviderKeys(): Promise<Set<string>> {
  const exemptNonFocusSql =
    STX_FEED_GATE_EXEMPT_KEYS.size > 0
      ? ` AND UPPER("providerKey") NOT IN (${Array.from(STX_FEED_GATE_EXEMPT_KEYS)
          .map((k) => `'${k.replace(/'/g, "''")}'`)
          .join(",")})`
      : "";
  const rows = await prisma.$queryRawUnsafe<Array<{ providerKey: string | null }>>(
    `
    SELECT "providerKey"
    FROM "SupplierVariant"
    WHERE "providerKey" ILIKE 'STX\\_%'
      AND (
        price >= $1
        OR (
          price > $2
          AND LOWER(COALESCE("supplierBrand", '')) NOT IN (${MAINSTREAM_EXEMPT_SQL_LIST})${exemptNonFocusSql}
        )
      )
    `,
    STX_HARD_CAP_CHF,
    STX_NONFOCUS_MAX_CHF
  );

  const set = new Set<string>();
  for (const row of rows) {
    const key = String(row.providerKey ?? "").trim();
    if (!key) continue;
    set.add(key);
  }
  for (const key of ABERRANT_OVERRIDE_KEYS) set.add(key);
  return set;
}

/**
 * SQL fragment mirroring FOCUS + LUXURY_KEEP buckets (i.e. brands that are
 * exempt from the >500 rule). Kept inline so the DB filter matches
 * `classifyStxBrand` exactly. Case-normalized (LOWER).
 *
 * Only used by `loadStxFeedGateProviderKeys`.
 */
const MAINSTREAM_EXEMPT_BRANDS_LOWER: readonly string[] = [
  // FOCUS
  "nike",
  "jordan",
  "asics",
  "asics sportstyle",
  "new balance",
  "on",
  "on running",
  "birkenstock",
  "hoka one one",
  "hoka",
  "nvidia",
  "lego",
  "salomon",
  "crocs",
  "the pokémon company",
  "the pokemon company",
  "pokemon",
  "pokémon",
  "saucony",
  "puma",
  "ugg",
  "brooks",
  "brooks running",
  "autry",
  "converse",
  "mizuno",
  "creality",
  // LUXURY_KEEP
  "gucci",
  "dior",
  "balenciaga",
  "amiri",
  "prada",
  "givenchy",
  "ferragamo",
  "salvatore ferragamo",
  "rick owens",
  "golden goose",
  "maison margiela",
  "mm6 maison margiela",
  "alexander mcqueen",
  "lanvin",
  "chanel",
  "christian louboutin",
  "chrome hearts",
  "bottega veneta",
  "saint laurent",
  "yves saint laurent",
  "valentino",
  "fendi",
  "dolce & gabbana",
  "dolce and gabbana",
  "versace",
  "burberry",
  "off-white",
  "off white",
  "louis vuitton",
  "hermes",
  "hermès",
  "celine",
  "céline",
  "loewe",
  "bally",
  "brunello cucinelli",
  "moschino",
  "acne studios",
  "jil sander",
  "raf simons",
  "maison mihara yasuhiro",
  "mihara yasuhiro",
  "aime leon dore",
  "aimé leon doré",
  "moncler",
  "canada goose",
  "arc'teryx",
  "arcteryx",
  "bearbrick",
  "be@rbrick",
  "kaws",
  "travis scott",
];

const MAINSTREAM_EXEMPT_SQL_LIST = MAINSTREAM_EXEMPT_BRANDS_LOWER
  .map((b) => `'${b.replace(/'/g, "''")}'`)
  .join(",");
