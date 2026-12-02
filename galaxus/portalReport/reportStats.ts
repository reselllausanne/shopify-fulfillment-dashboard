/**
 * Pure aggregation + diff helpers for portal reports (no I/O, unit-tested).
 */
import type { GalaxusErrorCode } from "./errorTaxonomy";
import type { PortalErrorRow } from "./parseAssortmentErrors";

export const UNKNOWN_SUPPLIER = "?";

export type ReportSummary = {
  errorRows: number;
  distinctProviderKeys: number;
  distinctGtins: number;
  byCode: Record<string, number>;
  /** supplier -> code -> error rows */
  bySupplierCode: Record<string, Record<string, number>>;
  /** supplier -> distinct ProviderKeys with >= 1 error */
  keysBySupplier: Record<string, number>;
  byAction: Record<string, number>;
  /** [title, rows], sorted desc, capped */
  topTitles: Array<[string, number]>;
  titleCode: Record<string, string>;
  titleDescriptions: Record<string, string>;
  maxFailureDate: string | null;
};

export class ReportAggregator {
  private rows = 0;
  private readonly keys = new Set<string>();
  private readonly gtins = new Set<string>();
  private readonly byCode = new Map<string, number>();
  private readonly bySupplierCode = new Map<string, Map<string, number>>();
  private readonly keysBySupplier = new Map<string, Set<string>>();
  private readonly byAction = new Map<string, number>();
  private readonly byTitle = new Map<string, number>();
  private readonly titleCode = new Map<string, string>();
  private readonly titleDescriptions = new Map<string, string>();
  private maxFailure: Date | null = null;

  add(row: Pick<PortalErrorRow, "providerKey" | "gtin" | "supplierKey" | "errorTitle" | "errorCode" | "actionType" | "description" | "failureDate">): void {
    this.rows += 1;
    this.keys.add(row.providerKey);
    if (row.gtin) this.gtins.add(row.gtin);
    const sup = row.supplierKey ?? UNKNOWN_SUPPLIER;
    this.byCode.set(row.errorCode, (this.byCode.get(row.errorCode) ?? 0) + 1);
    let sc = this.bySupplierCode.get(sup);
    if (!sc) this.bySupplierCode.set(sup, (sc = new Map()));
    sc.set(row.errorCode, (sc.get(row.errorCode) ?? 0) + 1);
    let ks = this.keysBySupplier.get(sup);
    if (!ks) this.keysBySupplier.set(sup, (ks = new Set()));
    ks.add(row.providerKey);
    const action = row.actionType ?? "?";
    this.byAction.set(action, (this.byAction.get(action) ?? 0) + 1);
    this.byTitle.set(row.errorTitle, (this.byTitle.get(row.errorTitle) ?? 0) + 1);
    if (!this.titleCode.has(row.errorTitle)) this.titleCode.set(row.errorTitle, row.errorCode);
    if (row.description && !this.titleDescriptions.has(row.errorTitle)) {
      this.titleDescriptions.set(row.errorTitle, row.description);
    }
    if (row.failureDate && (!this.maxFailure || row.failureDate > this.maxFailure)) this.maxFailure = row.failureDate;
  }

  /** ProviderKeys seen (live reference; do not mutate). */
  providerKeys(): ReadonlySet<string> {
    return this.keys;
  }

  summary(topTitles = 60): ReportSummary {
    const obj = <T>(m: Map<string, T>) => Object.fromEntries(m);
    return {
      errorRows: this.rows,
      distinctProviderKeys: this.keys.size,
      distinctGtins: this.gtins.size,
      byCode: obj(this.byCode),
      bySupplierCode: Object.fromEntries([...this.bySupplierCode].map(([s, m]) => [s, obj(m)])),
      keysBySupplier: Object.fromEntries([...this.keysBySupplier].map(([s, set]) => [s, set.size])),
      byAction: obj(this.byAction),
      topTitles: [...this.byTitle].sort((a, b) => b[1] - a[1]).slice(0, topTitles),
      titleCode: Object.fromEntries([...this.titleCode].filter(([t]) => this.byTitle.has(t))),
      titleDescriptions: obj(this.titleDescriptions),
      maxFailureDate: this.maxFailure ? this.maxFailure.toISOString() : null,
    };
  }
}

export type KeyDelta = {
  previousCount: number;
  currentCount: number;
  /** in current, not in previous */
  newCount: number;
  /** in previous, not in current (error gone: fixed, or product dropped from the feed) */
  resolvedCount: number;
  persistentCount: number;
  newSample: string[];
  resolvedSample: string[];
  newBySupplier: Record<string, number>;
  resolvedBySupplier: Record<string, number>;
};

export function diffProviderKeys(
  previous: ReadonlySet<string>,
  current: ReadonlySet<string>,
  sampleSize = 15
): KeyDelta {
  const newBySupplier: Record<string, number> = {};
  const resolvedBySupplier: Record<string, number> = {};
  const newSample: string[] = [];
  const resolvedSample: string[] = [];
  let newCount = 0;
  let resolvedCount = 0;
  const sup = (k: string) => {
    const i = k.indexOf("_");
    return i > 0 ? k.slice(0, i).toUpperCase() : UNKNOWN_SUPPLIER;
  };
  for (const k of current) {
    if (previous.has(k)) continue;
    newCount += 1;
    const s = sup(k);
    newBySupplier[s] = (newBySupplier[s] ?? 0) + 1;
    if (newSample.length < sampleSize) newSample.push(k);
  }
  for (const k of previous) {
    if (current.has(k)) continue;
    resolvedCount += 1;
    const s = sup(k);
    resolvedBySupplier[s] = (resolvedBySupplier[s] ?? 0) + 1;
    if (resolvedSample.length < sampleSize) resolvedSample.push(k);
  }
  return {
    previousCount: previous.size,
    currentCount: current.size,
    newCount,
    resolvedCount,
    persistentCount: current.size - newCount,
    newSample,
    resolvedSample,
    newBySupplier,
    resolvedBySupplier,
  };
}

/** supplier x code matrix rows sorted by total desc (for tables). */
export function supplierCodeMatrix(
  bySupplierCode: ReportSummary["bySupplierCode"]
): Array<{ supplier: string; total: number; codes: Record<string, number> }> {
  return Object.entries(bySupplierCode)
    .map(([supplier, codes]) => ({
      supplier,
      codes,
      total: Object.values(codes).reduce((a, b) => a + b, 0),
    }))
    .sort((a, b) => b.total - a.total);
}

export function topCode(codes: Record<string, number>): GalaxusErrorCode | null {
  let best: string | null = null;
  let n = -1;
  for (const [c, v] of Object.entries(codes)) {
    if (v > n) {
      best = c;
      n = v;
    }
  }
  return best as GalaxusErrorCode | null;
}
