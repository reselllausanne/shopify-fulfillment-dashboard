/**
 * Cross-check: what a portal report says vs what WE send.
 *
 * "Sent" sources (read-only, interchangeable):
 *  - archived feed files (PriceData_* / StockData_* "Processed_On" CSVs downloaded from the
 *    portal import history) -> what Galaxus actually received;
 *  - our DB snapshots GalaxusFeedOfferSnapshot / GalaxusFeedStockSnapshot (SELECT only).
 *
 * The PRICE feed defines the assortment for this account, so `inPrice` is the "sent" flag;
 * stock is the live-probable signal (stock > 0).
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { supplierKeyFromProviderKey } from "./errorTaxonomy";
import { gs1RestrictedReason } from "./gs1Restricted";
import { UNKNOWN_SUPPLIER } from "./reportStats";

export type SentEntry = { inPrice: boolean; inStock: boolean; price: number | null; stock: number | null };

export class SentAccumulator {
  readonly entries = new Map<string, SentEntry>();
  priceRows = 0;
  stockRows = 0;
  stockPositiveRows = 0;
  /** census of price-feed keys whose GTIN has a non-product GS1 prefix: "SUP|REASON" -> counts */
  readonly restricted = new Map<string, { sent: number; reported: number }>();
  readonly restrictedNotReportedSample: string[] = [];

  /** reportKeys: ProviderKeys listed in the report (always tracked). */
  constructor(private readonly reportKeys: ReadonlySet<string>) {}

  /** Call for every stock row BEFORE any price row (stock>0 keys are tracked too). */
  addStock(providerKey: string, quantity: number | null): void {
    this.stockRows += 1;
    const positive = quantity !== null && quantity > 0;
    if (positive) this.stockPositiveRows += 1;
    if (!positive && !this.reportKeys.has(providerKey)) return;
    const e = this.entries.get(providerKey) ?? { inPrice: false, inStock: false, price: null, stock: null };
    e.inStock = true;
    e.stock = quantity;
    this.entries.set(providerKey, e);
  }

  addPrice(providerKey: string, price: number | null): void {
    this.priceRows += 1;
    const us = providerKey.indexOf("_");
    if (us > 0) {
      const reason = gs1RestrictedReason(providerKey.slice(us + 1));
      if (reason) {
        const bucket = `${providerKey.slice(0, us).toUpperCase()}|${reason}`;
        const c = this.restricted.get(bucket) ?? { sent: 0, reported: 0 };
        c.sent += 1;
        if (this.reportKeys.has(providerKey)) c.reported += 1;
        else if (this.restrictedNotReportedSample.length < 10) this.restrictedNotReportedSample.push(providerKey);
        this.restricted.set(bucket, c);
      }
    }
    const tracked = this.entries.get(providerKey);
    if (!tracked && !this.reportKeys.has(providerKey)) return;
    const e = tracked ?? { inPrice: false, inStock: false, price: null, stock: null };
    e.inPrice = true;
    e.price = price;
    this.entries.set(providerKey, e);
  }
}

function splitCsvLine(line: string): string[] {
  if (line.indexOf('"') < 0) return line.split(",");
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

function toNumber(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function eachCsvRow(filePath: string, onRow: (get: (name: string) => string | undefined) => void): Promise<void> {
  const rl = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  let header: Map<string, number> | null = null;
  for await (const raw of rl) {
    if (!raw) continue;
    const cells = splitCsvLine(raw);
    if (!header) {
      header = new Map(cells.map((h, i) => [h.replace(/^\uFEFF/, "").trim(), i]));
      continue;
    }
    const h = header;
    onRow((name) => {
      const i = h.get(name);
      return i === undefined ? undefined : cells[i];
    });
  }
}

export async function scanArchivedFeedFiles(
  files: { stockCsv?: string | null; priceCsv?: string | null },
  acc: SentAccumulator
): Promise<void> {
  if (files.stockCsv) {
    await eachCsvRow(files.stockCsv, (get) => {
      const key = (get("ProviderKey") ?? "").trim();
      if (key) acc.addStock(key, toNumber(get("QuantityOnStock")));
    });
  }
  if (files.priceCsv) {
    await eachCsvRow(files.priceCsv, (get) => {
      const key = (get("ProviderKey") ?? "").trim();
      if (!key) return;
      acc.addPrice(key, toNumber(get("PurchasePriceExclVat_CHF") ?? get("SalesPriceExclVat_CHF")));
    });
  }
}

/** Minimal prisma shape used by the DB source (SELECT only). */
export type RawQueryClient = { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> };

const DB_PAGE = 20_000;

/** Read-only keyset scan of the snapshot tables. Only two JSON fields are extracted. */
export async function scanDbSnapshots(db: RawQueryClient, acc: SentAccumulator): Promise<void> {
  let after = "";
  for (;;) {
    const rows = await db.$queryRawUnsafe<Array<{ k: string; q: string | null }>>(
      `SELECT "providerKey" AS k, "rowJson"->>'QuantityOnStock' AS q FROM "GalaxusFeedStockSnapshot" WHERE "providerKey" > $1 ORDER BY "providerKey" LIMIT ${DB_PAGE}`,
      after
    );
    for (const r of rows) acc.addStock(r.k, toNumber(r.q ?? undefined));
    if (rows.length < DB_PAGE) break;
    after = rows[rows.length - 1].k;
  }
  after = "";
  for (;;) {
    const rows = await db.$queryRawUnsafe<Array<{ k: string; p: string | null }>>(
      `SELECT "providerKey" AS k, COALESCE("rowJson"->>'PurchasePriceExclVat_CHF', "rowJson"->>'SalesPriceExclVat_CHF') AS p FROM "GalaxusFeedOfferSnapshot" WHERE "providerKey" > $1 ORDER BY "providerKey" LIMIT ${DB_PAGE}`,
      after
    );
    for (const r of rows) acc.addPrice(r.k, toNumber(r.p ?? undefined));
    if (rows.length < DB_PAGE) break;
    after = rows[rows.length - 1].k;
  }
}

export type CrossCheckResult = {
  reportedKeys: number;
  /** reported AND in the price feed we sent */
  reportedAndSent: number;
  /** reported but no longer in our feeds (stale error / removed on our side) */
  reportedNotSent: number;
  reportedSentWithStock: number;
  reportedSentStockZero: number;
  reportedSentNoStockRow: number;
  /** stock>0 sent and priced, ABSENT from the report: live-probable (or still importing) */
  liveProbable: number;
  /** stock>0 but no price row: not in the assortment, Galaxus ignores it */
  stockWithoutPrice: number;
  totalStockPositive: number;
  priceRows: number;
  stockRows: number;
  bySupplier: Record<
    string,
    { reported: number; reportedSent: number; reportedSentWithStock: number; stale: number; liveProbable: number }
  >;
  /** primary error code distribution among reported keys sent WITH stock>0 (the real blockers) */
  blockersByCode: Record<string, number>;
  /** price-feed keys with a restricted GS1 prefix (structurally valid, Galaxus rejects) */
  restrictedGtin: {
    sent: number;
    reported: number;
    notReported: number;
    byBucket: Record<string, { sent: number; reported: number }>;
    notReportedSample: string[];
  };
  samples: {
    reportedSentWithStock: Array<{ providerKey: string; stock: number | null; price: number | null; codes: string[] }>;
    liveProbable: Array<{ providerKey: string; stock: number | null; price: number | null }>;
    stale: string[];
  };
};

export function computeCrossCheck(
  reportKeyCodes: ReadonlyMap<string, readonly string[]>,
  acc: SentAccumulator,
  sampleSize = 15
): CrossCheckResult {
  const bySupplier: CrossCheckResult["bySupplier"] = {};
  const sup = (k: string) => supplierKeyFromProviderKey(k) ?? UNKNOWN_SUPPLIER;
  const row = (s: string) =>
    (bySupplier[s] ??= { reported: 0, reportedSent: 0, reportedSentWithStock: 0, stale: 0, liveProbable: 0 });
  const res: CrossCheckResult = {
    reportedKeys: reportKeyCodes.size,
    reportedAndSent: 0,
    reportedNotSent: 0,
    reportedSentWithStock: 0,
    reportedSentStockZero: 0,
    reportedSentNoStockRow: 0,
    liveProbable: 0,
    stockWithoutPrice: 0,
    totalStockPositive: acc.stockPositiveRows,
    priceRows: acc.priceRows,
    stockRows: acc.stockRows,
    bySupplier,
    blockersByCode: {},
    restrictedGtin: { sent: 0, reported: 0, notReported: 0, byBucket: {}, notReportedSample: acc.restrictedNotReportedSample },
    samples: { reportedSentWithStock: [], liveProbable: [], stale: [] },
  };

  for (const [key, codes] of reportKeyCodes) {
    const s = row(sup(key));
    s.reported += 1;
    const e = acc.entries.get(key);
    if (!e || !e.inPrice) {
      res.reportedNotSent += 1;
      s.stale += 1;
      if (res.samples.stale.length < sampleSize) res.samples.stale.push(key);
      continue;
    }
    res.reportedAndSent += 1;
    s.reportedSent += 1;
    if (!e.inStock) res.reportedSentNoStockRow += 1;
    else if ((e.stock ?? 0) > 0) {
      res.reportedSentWithStock += 1;
      s.reportedSentWithStock += 1;
      for (const c of codes) res.blockersByCode[c] = (res.blockersByCode[c] ?? 0) + 1;
      if (res.samples.reportedSentWithStock.length < sampleSize) {
        res.samples.reportedSentWithStock.push({ providerKey: key, stock: e.stock, price: e.price, codes: [...codes] });
      }
    } else res.reportedSentStockZero += 1;
  }

  for (const [key, e] of acc.entries) {
    if (!e.inStock || (e.stock ?? 0) <= 0) continue;
    if (reportKeyCodes.has(key)) continue;
    if (!e.inPrice) {
      res.stockWithoutPrice += 1;
      continue;
    }
    res.liveProbable += 1;
    row(sup(key)).liveProbable += 1;
    if (res.samples.liveProbable.length < sampleSize) {
      res.samples.liveProbable.push({ providerKey: key, stock: e.stock, price: e.price });
    }
  }
  for (const [bucket, c] of acc.restricted) {
    res.restrictedGtin.byBucket[bucket] = c;
    res.restrictedGtin.sent += c.sent;
    res.restrictedGtin.reported += c.reported;
  }
  res.restrictedGtin.notReported = res.restrictedGtin.sent - res.restrictedGtin.reported;
  return res;
}
