/**
 * Amazon demand per model, from pckt's Amazon search (credits we already pay for): for each model we sold,
 * search its name on an Amazon storefront and read what the results page shows — is the model there,
 * at what price, and Amazon's own "X+ bought in past month" badge. Keepa (scripts/keepa-amazon-check.ts)
 * gives the per-size picture; this gives the per-model demand.
 *
 *   npx tsx scripts/amazon-demand-pckt.ts --dry
 *   npx tsx scripts/amazon-demand-pckt.ts --limit=2000 --domain=DE
 *
 * Answers cached in <out>/pckt-amazon-<domain>.jsonl (one line per query): reruns spend nothing twice.
 */
import { config as loadEnv } from "dotenv";
loadEnv({ path: ".env.local" });
loadEnv();
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prismaDirect } from "@/app/lib/prisma";
import { PcktClient } from "@/pckt/client";
import { amazonMargin, toCsv } from "@/lib/keepa/amazonCheck";
import { chfRates } from "@/lib/fx/chf";
import { matchesModel, parseBoughtLastMonth, searchQueryFor } from "@/lib/keepa/amazonSearchMatch";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "1"];
  }),
);
const DOMAIN = String(args.domain ?? "DE").toUpperCase();
const VAT: Record<string, number> = { DE: 0.19, FR: 0.2, IT: 0.22, ES: 0.21, NL: 0.21, BE: 0.21, PL: 0.23, SE: 0.25, IE: 0.23 };
const LIMIT = Number(args.limit ?? 2000);
const DAYS = Number(args.days ?? 365);
const OUT = args.out ?? "tmp/keepa-amazon-check";
const DRY = "dry" in args;

type Model = { name: string; brand: string; sold: number; sizes: number; minCostChf: number };
type Hit = { asin?: string; title?: string; price?: number; sponsored?: boolean; bought_last_month?: string; position?: number };

async function loadModels(): Promise<Model[]> {
  return prismaDirect.$queryRawUnsafe<Model[]>(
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
             COALESCE(v."supplierProductName", '') AS name, COALESCE(v."supplierBrand", '') AS brand
        FROM "SupplierVariant" v
       WHERE starts_with(v."supplierVariantId", 'stx_') AND v."standardBuyPrice" > 0 AND v.gtin IS NOT NULL
       ORDER BY v.gtin, v."standardBuyPrice" ASC
    )
    SELECT stx.name, MIN(stx.brand) AS brand, SUM(g.sold)::int AS sold, COUNT(*)::int AS sizes, MIN(stx.cost) AS "minCostChf"
      FROM g JOIN stx ON stx.gtin = g.gtin
     WHERE stx.name <> ''
     GROUP BY stx.name
     ORDER BY SUM(g.sold) DESC
     LIMIT $2::int`,
    DAYS,
    LIMIT,
  );
}

function readCache(file: string): Map<string, Hit[]> {
  const m = new Map<string, Hit[]>();
  if (!existsSync(file)) return m;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const { query, products } = JSON.parse(line) as { query: string; products: Hit[] };
    m.set(query, products);
  }
  return m;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const models = await loadModels();
  console.log(`Models: ${models.length} (sold ${models.reduce((s, m) => s + m.sold, 0)} units in ${DAYS} days)`);
  if (DRY) {
    console.table(models.slice(0, 10).map((m) => ({ ...m, query: searchQueryFor(m.name) })));
    return;
  }
  const cacheFile = join(OUT, `pckt-amazon-${DOMAIN.toLowerCase()}.jsonl`);
  const cache = readCache(cacheFile);
  // Key read here, not at import time: imports run before loadEnv() above.
  const pckt = new PcktClient({ apiKey: process.env.PCKT_API_KEY, rps: Number(process.env.PCKT_RPS ?? 3) });
  let done = 0;
  for (const m of models) {
    const query = searchQueryFor(m.name);
    if (cache.has(query)) continue;
    try {
      const body = await pckt.get<{ products?: Hit[] }>("/v1/amazon/search", { query, domain: `AMAZON_DOMAIN_${DOMAIN}` });
      const products = body.products ?? [];
      appendFileSync(cacheFile, JSON.stringify({ query, products }) + "\n");
      cache.set(query, products);
    } catch (e) {
      console.log(`  ${query}: ${e instanceof Error ? e.message.slice(0, 120) : e}`);
    }
    if (++done % 100 === 0) console.log(`  ${done} searches`);
  }

  const chfPerEur = (await chfRates()).EUR;
  const vat = VAT[DOMAIN] ?? 0.19;
  const rows = models.map((m) => {
    const hits = (cache.get(searchQueryFor(m.name)) ?? []).filter((h) => matchesModel(m.name, m.brand, h.title ?? ""));
    const organic = hits.filter((h) => !h.sponsored);
    const bought = hits.map((h) => parseBoughtLastMonth(h.bought_last_month)).filter((n): n is number => n != null);
    const prices = hits.map((h) => h.price ?? 0).filter((p) => p > 0).sort((a, b) => a - b);
    const low = prices[0];
    // Median, not lowest: the lowest card is often a kids size or a different item.
    const mid = prices.length ? prices[Math.floor(prices.length / 2)] : undefined;
    const margin = mid ? amazonMargin({ priceInclVat: mid, vatRate: vat, referralFeeRate: 0.15, chfPerUnit: chfPerEur, costChf: m.minCostChf }) : null;
    return {
      brand: m.brand,
      model: m.name,
      soldByUs: m.sold,
      sizesSold: m.sizes,
      ourMinCostChf: m.minCostChf,
      onAmazon: hits.length ? "oui" : "non",
      listings: hits.length,
      organicListings: organic.length,
      boughtLastMonth: bought.reduce((s, n) => s + n, 0) || "",
      amazonLowPrice: low ?? "",
      amazonMedianPrice: prices.length ? prices[Math.floor(prices.length / 2)] : "",
      marginAtMedianChf: margin?.marginChf ?? "",
      topTitle: hits[0]?.title?.slice(0, 120) ?? "",
      searched: cache.has(searchQueryFor(m.name)) ? "yes" : "no",
    };
  });
  const searched = rows.filter((r) => r.searched === "yes");
  const found = searched.filter((r) => r.onAmazon === "oui");
  const withDemand = found.filter((r) => r.boughtLastMonth !== "");
  const summary = {
    storefront: `amazon.${DOMAIN.toLowerCase()}`,
    modelsSearched: searched.length,
    onAmazon: found.length,
    notOnAmazon: searched.length - found.length,
    withBoughtBadge: withDemand.length,
    boughtLastMonthTotal: withDemand.reduce((s, r) => s + Number(r.boughtLastMonth), 0),
    profitableAtMedianPrice: found.filter((r) => typeof r.marginAtMedianChf === "number" && r.marginAtMedianChf >= 15).length,
  };
  writeFileSync(join(OUT, `pckt-amazon-${DOMAIN.toLowerCase()}.csv`), toCsv(rows));
  writeFileSync(join(OUT, `pckt-summary-${DOMAIN.toLowerCase()}.json`), JSON.stringify(summary, null, 2));
  console.log(summary);
  console.log(`credits used: ${JSON.stringify(pckt.getMetrics())}`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prismaDirect.$disconnect());
