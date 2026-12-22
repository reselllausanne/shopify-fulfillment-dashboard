/**
 * Amazon fast check through Keepa: are the pairs we already sell worth listing on Amazon?
 *
 * Takes the barcodes we sold over the last N days (Galaxus, Shopify, Decathlon) that have a StockX buy
 * price, asks Keepa for the Amazon listing of each barcode, and compares what Amazon would pay us at
 * today's cheapest new offer with our StockX cost. Read-only on our side; Keepa tokens are the only cost.
 *
 *   npx tsx scripts/keepa-amazon-check.ts --dry                 # candidates only, no Keepa call
 *   KEEPA_API_KEY=… npx tsx scripts/keepa-amazon-check.ts --limit=500 --market=de
 *   npx tsx scripts/keepa-amazon-check.ts --from-cache          # recompute from saved Keepa answers
 *
 * Options: --market=de|fr|it|es (de) --limit=N (5000) --days=N (365) --fee=0.1545 (Amazon referral fee)
 *          --min-margin=15 (CHF for "rentable") --out=dir (tmp/keepa-amazon-check)
 *
 * Answers are cached per market in <out>/keepa-<market>.jsonl, so a stopped run resumes without paying twice.
 */
import { config as loadEnv } from "dotenv";
loadEnv({ path: ".env.local" });
loadEnv();
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prismaDirect } from "@/app/lib/prisma";
import { chfRates } from "@/lib/fx/chf";
import {
  AMAZON_MARKETS,
  amazonMargin,
  matchListings,
  normalizeCode,
  toCsv,
  verdictFor,
  waitMsForTokens,
  type KeepaProduct,
  type Verdict,
} from "@/lib/keepa/amazonCheck";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "1"];
  }),
);
const market = AMAZON_MARKETS[args.market ?? "de"];
if (!market) throw new Error(`Unknown --market=${args.market}; use ${Object.keys(AMAZON_MARKETS).join("|")}`);
const LIMIT = Number(args.limit ?? 5000);
const DAYS = Number(args.days ?? 365);
const FEE = Number(args.fee ?? 0.1545);
const MIN_MARGIN = Number(args["min-margin"] ?? 15);
const OUT = args.out ?? "tmp/keepa-amazon-check";
const DRY = "dry" in args;
const FROM_CACHE = "from-cache" in args;
const KEY = process.env.KEEPA_API_KEY?.trim();
/** sold = barcodes we sold (default); catalog = random sample of StockX sizes we could list. */
const SOURCE = args.source === "catalog" ? "catalog" : "sold";
const TAG = SOURCE === "catalog" ? `${market.key}-catalog` : market.key;

type Candidate = { gtin: string; sold: number; costChf: number; name: string; brand: string; size: string };

async function loadCandidates(): Promise<Candidate[]> {
  if (SOURCE === "catalog") {
    // TABLESAMPLE reads ~3 % of the table's pages instead of sorting a million rows.
    return prismaDirect.$queryRawUnsafe<Candidate[]>(
      `
      SELECT DISTINCT ON (v.gtin) v.gtin, 0 AS sold, v."standardBuyPrice"::float8 AS "costChf",
             COALESCE(v."supplierProductName", '') AS name, COALESCE(v."supplierBrand", '') AS brand,
             COALESCE(v."sizeNormalized", v."sizeRaw", '') AS size
        FROM "SupplierVariant" v TABLESAMPLE SYSTEM (3) REPEATABLE (42)
       WHERE starts_with(v."supplierVariantId", 'stx_') AND v."standardBuyPrice" > 0 AND v.gtin IS NOT NULL
       ORDER BY v.gtin
       LIMIT $1::int`,
      LIMIT,
    );
  }
  return prismaDirect.$queryRawUnsafe<Candidate[]>(
    `
    WITH sold AS (
      SELECT l.gtin, l.quantity q FROM "GalaxusOrderLine" l JOIN "GalaxusOrder" o ON o.id = l."orderId"
       WHERE o."orderDate" > now() - make_interval(days => $1::int) AND o."cancelledAt" IS NULL AND l.gtin IS NOT NULL
      UNION ALL
      SELECT gtin, quantity FROM "ShopifyPaidLineState"
       WHERE "firstSeenAt" > now() - make_interval(days => $1::int) AND gtin IS NOT NULL
      UNION ALL
      SELECT l.gtin, l.quantity FROM "DecathlonOrderLine" l JOIN "DecathlonOrder" o ON o.id = l."orderId"
       WHERE o."orderDate" > now() - make_interval(days => $1::int) AND l.gtin IS NOT NULL
    ), g AS (SELECT gtin, SUM(q)::int AS sold FROM sold GROUP BY gtin),
    stx AS (
      SELECT DISTINCT ON (v.gtin) v.gtin, v."standardBuyPrice"::float8 AS cost,
             COALESCE(v."supplierProductName", '') AS name, COALESCE(v."supplierBrand", '') AS brand,
             COALESCE(v."sizeNormalized", v."sizeRaw", '') AS size
        FROM "SupplierVariant" v
       WHERE starts_with(v."supplierVariantId", 'stx_') AND v."standardBuyPrice" > 0 AND v.gtin IS NOT NULL
       ORDER BY v.gtin, v."standardBuyPrice" ASC
    )
    SELECT g.gtin, g.sold, stx.cost AS "costChf", stx.name, stx.brand, stx.size
      FROM g JOIN stx ON stx.gtin = g.gtin
     ORDER BY g.sold DESC, stx.cost DESC
     LIMIT $2::int`,
    DAYS,
    LIMIT,
  );
}

type TokenStatus = { tokensLeft: number; refillIn: number; refillRate: number };

async function keepa(path: string, params: Record<string, string | number>, need = 1): Promise<any> {
  const qs = new URLSearchParams({ key: KEY!, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`https://api.keepa.com/${path}?${qs}`);
    } catch (e) {
      // Network blip (seen after ~1 h of calls): wait and retry the same batch; nothing was charged.
      if (attempt >= 20) throw e;
      console.log(`  Keepa: network error (${e instanceof Error ? e.message : e}), retry in 30 s`);
      await sleep(30_000);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    if (res.status === 429 && attempt < 20) {
      const wait = waitMsForTokens(body as TokenStatus, need);
      console.log(`  Keepa: tokens empty, waiting ${Math.round(wait / 1000)} s`);
      await sleep(wait || 60_000);
      continue;
    }
    if (!res.ok) throw new Error(`Keepa ${path} HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
    return body;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readCache(file: string): Map<string, KeepaProduct[]> {
  const byCode = new Map<string, KeepaProduct[]>();
  if (!existsSync(file)) return byCode;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const { codes, products } = JSON.parse(line) as { codes: string[]; products: KeepaProduct[] };
    for (const c of codes) byCode.set(c, products);
  }
  return byCode;
}

async function fetchMissing(candidates: Candidate[], cacheFile: string, cache: Map<string, KeepaProduct[]>) {
  const todo = candidates.map((c) => c.gtin).filter((g) => !cache.has(g));
  if (!todo.length) return;
  if (!KEY) throw new Error("KEEPA_API_KEY missing: add it to .env.local (or run with --dry / --from-cache).");
  let status: TokenStatus = await keepa("token", {});
  const batchSize = Math.min(100, Math.max(10, status.refillRate || 20));
  console.log(`Keepa: ${todo.length} barcodes to look up, ${status.tokensLeft} tokens, +${status.refillRate}/min, batches of ${batchSize}`);
  for (let i = 0; i < todo.length; i += batchSize) {
    const codes = todo.slice(i, i + batchSize);
    const wait = waitMsForTokens(status, codes.length);
    if (wait > 0) await sleep(wait);
    const body = await keepa("product", {
      domain: market.keepaDomain,
      code: codes.join(","),
      stats: 90,
      history: 0,
    }, codes.length);
    status = { tokensLeft: body.tokensLeft, refillIn: body.refillIn, refillRate: body.refillRate };
    const products: KeepaProduct[] = body.products ?? [];
    appendFileSync(cacheFile, JSON.stringify({ codes, products }) + "\n");
    for (const c of codes) cache.set(c, products);
    console.log(`  ${Math.min(i + batchSize, todo.length)}/${todo.length} · ${products.length} listings · ${body.tokensConsumed ?? "?"} tokens used · ${status.tokensLeft} left`);
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const candidates = await loadCandidates();
  const units = candidates.reduce((s, c) => s + c.sold, 0);
  console.log(SOURCE === "catalog" ? `Candidates: ${candidates.length} StockX sizes sampled from the catalog` : `Candidates: ${candidates.length} barcodes sold in ${DAYS} days with a StockX buy price (${units} units)`);
  if (DRY) {
    console.table(candidates.slice(0, 15));
    return;
  }

  const cacheFile = join(OUT, `keepa-${market.key}.jsonl`);
  const cache = readCache(cacheFile);
  if (!FROM_CACHE) await fetchMissing(candidates, cacheFile, cache);

  const rates = await chfRates();
  const chfPerUnit = rates[market.currency];
  const rows = candidates.map((c) => {
    const listing = matchListings([c.gtin], cache.get(c.gtin) ?? []).get(c.gtin);
    const margin =
      listing?.priceNow != null
        ? amazonMargin({ priceInclVat: listing.priceNow, vatRate: market.vatRate, referralFeeRate: FEE, chfPerUnit, costChf: c.costChf })
        : null;
    const verdict: Verdict = cache.has(c.gtin) ? verdictFor(listing, margin, MIN_MARGIN) : "absent";
    return {
      verdict,
      gtin: c.gtin,
      brand: c.brand,
      name: c.name,
      size: c.size,
      soldByUs: c.sold,
      stockxCostChf: c.costChf,
      amazonPrice: listing?.priceNow ?? "",
      amazonAvg90: listing?.priceAvg90 ?? "",
      amazonPayoutChf: margin?.payoutChf ?? "",
      marginChf: margin?.marginChf ?? "",
      marginPct: margin?.marginPct ?? "",
      newOffers: listing?.newOffers ?? "",
      salesRank: listing?.salesRank ?? "",
      rankDrops30: listing?.rankDrops30 ?? "",
      monthlySold: listing?.monthlySold ?? "",
      asin: listing?.asin ?? "",
      amazonTitle: listing?.title ?? "",
      checked: cache.has(c.gtin) ? "yes" : "no",
    };
  });

  const checked = rows.filter((r) => r.checked === "yes");
  const count = (v: Verdict) => checked.filter((r) => r.verdict === v).length;
  const winners = checked
    .filter((r) => r.verdict === "rentable")
    .sort((a, b) => Number(b.marginChf) * (1 + Number(b.rankDrops30 || 0)) - Number(a.marginChf) * (1 + Number(a.rankDrops30 || 0)));
  const byBrand: Record<string, number> = {};
  for (const r of winners) byBrand[r.brand || "?"] = (byBrand[r.brand || "?"] ?? 0) + 1;

  const summary = {
    market: `amazon.${market.key}`,
    referralFee: FEE,
    vatRate: market.vatRate,
    chfPerEur: chfPerUnit,
    minMarginChf: MIN_MARGIN,
    checked: checked.length,
    found: checked.length - count("absent"),
    withLivePrice: checked.filter((r) => r.amazonPrice !== "").length,
    rentable: count("rentable"),
    limite: count("limite"),
    perte: count("perte"),
    sansOffre: count("sans offre"),
    absent: count("absent"),
    medianMarginChf: median(checked.filter((r) => r.marginChf !== "").map((r) => Number(r.marginChf))),
    rentableByBrand: Object.fromEntries(Object.entries(byBrand).sort((a, b) => b[1] - a[1]).slice(0, 15)),
  };

  writeFileSync(join(OUT, `amazon-${TAG}.csv`), toCsv(rows.sort((a, b) => num(b.marginChf) - num(a.marginChf))));
  writeFileSync(join(OUT, `summary-${TAG}.json`), JSON.stringify(summary, null, 2));
  console.log(summary);
  console.table(winners.slice(0, 25).map((r) => ({ brand: r.brand, name: r.name.slice(0, 40), size: r.size, cost: r.stockxCostChf, amazon: r.amazonPrice, margin: r.marginChf, drops30: r.rankDrops30, offers: r.newOffers })));
  console.log(`CSV: ${join(OUT, `amazon-${TAG}.csv`)}`);
}

const num = (v: number | string) => (typeof v === "number" ? v : -1e9);

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prismaDirect.$disconnect());
