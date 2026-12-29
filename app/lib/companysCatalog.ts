/**
 * One full read of the Companys shop: every product, every size, kept in a file, with a verdict on whether the read
 * can be trusted as « this is the whole shop » (only then may a product that was not seen be taken off sale).
 * Nothing here touches the database.
 */
import fs from "node:fs";
import path from "node:path";
import {
  CompanysPageGoneError,
  companysProductId,
  discoverCompanysProducts,
  fetchCompanysProduct,
  runPool,
  type CompanysDiscovery,
  type CompanysProduct,
} from "@/app/lib/companysClient";
import { isValidEan13 } from "@/app/lib/scrapedShop";

/** A read is the whole shop only below these limits. */
export const COMPANYS_MAX_FAILED_SHARE = 0.01;
export const COMPANYS_MAX_DISAGREE_SHARE = 0.02;
/** Fewer products than this share of the last complete read = something broke, not a sale. */
export const COMPANYS_MIN_VS_LAST = 0.8;
/** An interrupted read younger than this is picked up where it stopped; older data is read again. */
const RESUME_MAX_AGE_MS = 3 * 3_600_000;

export type CompanysRead = {
  startedAt: string;
  finishedAt: string;
  discovery: Omit<CompanysDiscovery, "slugs"> & { slugs: number };
  products: CompanysProduct[];
  /** Listed by the shop but the page no longer exists. */
  gone: string[];
  failed: Array<{ slug: string; error: string }>;
  resumed: number;
  partial: boolean;
};

export function companysDataDir(): string {
  return path.resolve(process.env.SCRAPER_CPY_DATA_DIR || path.join(process.cwd(), ".data", "companys"));
}

export function companysConcurrency(): number {
  const n = Number(process.env.SCRAPER_CPY_CONCURRENCY || 8);
  return Number.isFinite(n) ? Math.min(12, Math.max(1, Math.floor(n))) : 8;
}

type PartialLine = { p?: CompanysProduct; gone?: string };

function readPartial(file: string): { products: Map<string, CompanysProduct>; gone: Set<string> } {
  const products = new Map<string, CompanysProduct>();
  const gone = new Set<string>();
  try {
    if (Date.now() - fs.statSync(file).birthtimeMs > RESUME_MAX_AGE_MS) return { products, gone };
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as PartialLine;
        if (row.p) products.set(row.p.slug, row.p);
        else if (row.gone) gone.add(row.gone);
      } catch {
        /* the line being written when the read was cut */
      }
    }
  } catch {
    /* no interrupted read */
  }
  return { products, gone };
}

export async function readCompanysCatalog(
  opts: { maxProducts?: number; onProgress?: (done: number, total: number, failed: number) => void } = {}
): Promise<CompanysRead> {
  const startedAt = new Date().toISOString();
  const concurrency = companysConcurrency();
  const dir = companysDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const partialFile = path.join(dir, "reading.jsonl");

  const { products, gone } = opts.maxProducts ? { products: new Map(), gone: new Set<string>() } : readPartial(partialFile);
  const resumed = products.size;
  if (!resumed && !opts.maxProducts) fs.rmSync(partialFile, { force: true });
  const out = opts.maxProducts ? null : fs.createWriteStream(partialFile, { flags: "a" });

  const found = await discoverCompanysProducts(concurrency);
  const known = new Set<string>(found.slugs.map(companysProductId));
  let queue = found.slugs.filter((s) => !products.has(s) && !gone.has(s));
  if (opts.maxProducts) queue = queue.slice(0, opts.maxProducts);
  let failed = new Map<string, string>();
  let done = 0;

  const readAll = async (slugs: string[], workers: number) => {
    const more: string[] = [];
    await runPool(slugs, workers, async (slug) => {
      try {
        const product = await fetchCompanysProduct(slug);
        products.set(slug, product);
        out?.write(`${JSON.stringify({ p: product })}\n`);
        for (const s of product.siblingSlugs) {
          if (!known.has(companysProductId(s))) {
            known.add(companysProductId(s));
            more.push(s);
          }
        }
      } catch (error) {
        if (error instanceof CompanysPageGoneError) {
          gone.add(slug);
          out?.write(`${JSON.stringify({ gone: slug })}\n`);
        } else failed.set(slug, String((error as Error)?.message ?? error).slice(0, 200));
      }
      if (++done % 500 === 0) opts.onProgress?.(done, known.size, failed.size);
    });
    return more;
  };

  // Colours named only by their sister pages are read too, until no new one shows up.
  while (queue.length) queue = opts.maxProducts ? (await readAll(queue, concurrency), []) : await readAll(queue, concurrency);
  if (failed.size) {
    const again = [...failed.keys()];
    failed = new Map();
    await readAll(again, 2);
  }
  await new Promise<void>((resolve) => (out ? out.end(() => resolve()) : resolve()));

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    discovery: { ...found, slugs: known.size },
    products: [...products.values()],
    gone: [...gone],
    failed: [...failed].map(([slug, error]) => ({ slug, error })),
    resumed,
    partial: Boolean(opts.maxProducts),
  };
}

/** The two sources of the page say the same thing about this size. */
export function companysSourcesAgree(product: CompanysProduct, size: CompanysProduct["sizes"][number]): boolean {
  return (
    size.listedInStock !== null &&
    size.listedInStock === size.stock > 0 &&
    size.listedPriceChf !== null &&
    Math.abs(size.listedPriceChf - product.priceChf) < 0.005
  );
}

export type CompanysHealth = {
  complete: boolean;
  reasons: string[];
  products: number;
  sizes: number;
  sizesInStock: number;
  pieces: number;
  badBarcodes: number;
  duplicateBarcodes: number;
  disagree: number;
  /** Share of products that carry each field, 0–1. */
  filled: Record<string, number>;
};

const CHECKED_FIELDS = [
  "title", "brand", "gender", "shopGroup", "modelGroup", "colorName", "colorGroup", "composition", "description", "fit",
] as const satisfies ReadonlyArray<keyof CompanysProduct>;

export function companysHealth(read: CompanysRead, lastCompleteProducts: number | null): CompanysHealth {
  const reasons: string[] = [];
  const owners = new Map<string, string>();
  let sizes = 0;
  let sizesInStock = 0;
  let pieces = 0;
  let badBarcodes = 0;
  let duplicateBarcodes = 0;
  let disagree = 0;
  for (const p of read.products) {
    for (const s of p.sizes) {
      sizes++;
      pieces += s.stock;
      if (s.stock > 0) sizesInStock++;
      if (!isValidEan13(s.gtin)) badBarcodes++;
      else if (owners.has(s.gtin)) duplicateBarcodes++;
      else owners.set(s.gtin, p.slug);
      if (!companysSourcesAgree(p, s)) disagree++;
    }
  }
  const n = read.products.length;
  const share = (test: (p: CompanysProduct) => boolean) => (n ? read.products.filter(test).length / n : 0);
  const filled: Record<string, number> = {};
  for (const f of CHECKED_FIELDS) filled[f] = share((p) => Boolean(p[f]));
  filled.photo = share((p) => p.images.length > 0);
  filled.price = share((p) => p.priceChf > 0);
  filled.sizes = share((p) => p.sizes.length > 0);

  if (read.partial) reasons.push("read limited on purpose");
  if (n === 0) reasons.push("no product read");
  const tried = n + read.failed.length;
  if (tried && read.failed.length / tried > COMPANYS_MAX_FAILED_SHARE) {
    reasons.push(`${read.failed.length} of ${tried} pages could not be read`);
  }
  if (sizes && disagree / sizes > COMPANYS_MAX_DISAGREE_SHARE) {
    reasons.push(`price or stock disagree inside the page on ${disagree} of ${sizes} sizes`);
  }
  if (n && sizesInStock === 0) reasons.push("no size in stock at all");
  if (lastCompleteProducts && n < lastCompleteProducts * COMPANYS_MIN_VS_LAST) {
    reasons.push(`only ${n} products, ${lastCompleteProducts} at the last complete read`);
  }
  return {
    complete: reasons.length === 0,
    reasons, products: n, sizes, sizesInStock, pieces, badBarcodes, duplicateBarcodes, disagree, filled,
  };
}

// ---------------------------------------------------------------- the files

type LastComplete = { finishedAt: string; products: number };

export function lastCompleteCompanysRead(): LastComplete | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(companysDataDir(), "last-complete.json"), "utf8")) as LastComplete;
  } catch {
    return null;
  }
}

/** Keep the read: `catalog.json` is the last complete one, `catalog-refused.json` one that failed its checks. */
export function saveCompanysRead(read: CompanysRead, health: CompanysHealth): string {
  const dir = companysDataDir();
  const file = path.join(dir, health.complete ? "catalog.json" : "catalog-refused.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...read, health }));
  fs.renameSync(`${file}.tmp`, file);
  if (health.complete) {
    fs.writeFileSync(
      path.join(dir, "last-complete.json"),
      JSON.stringify({ finishedAt: read.finishedAt, products: health.products } satisfies LastComplete)
    );
  }
  if (!read.partial) fs.rmSync(path.join(dir, "reading.jsonl"), { force: true });
  return file;
}
