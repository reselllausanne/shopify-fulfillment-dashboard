import { toGtin14 } from "@/galaxus/orders/gtinKey";
import { galaxusLineWarehouseStockHint, isGalaxusStxSupplierLine } from "@/galaxus/warehouse/lineInventorySource";

/** Pure rules of the EDI follow-ups (CANR / EOLN / ORDR updates), kept apart from prisma and the SFTP for the tests. */

/**
 * Verdicts that mean "the pair cannot be had": no seller left, or far too expensive.
 *
 * `not_stockx` is NOT one of them. It only says the buyer does not buy this line on StockX: partner stock (NER_,
 * GLD_), our own shelf (WHS_), a pair we already hold, a never-buy rule. Those lines are delivered another way.
 * A dry run on 2026-12-30 with it in the set listed 141 live orders to cancel, 143 of their 147 lines being NER
 * partner lines waiting for their normal shipment.
 */
export const EOLN_UNBUYABLE_STATUSES = new Set(["no_sellers", "too_expensive"]);

type EolnLineKeys = {
  supplierPid?: string | null;
  supplierVariantId?: string | null;
  providerKey?: string | null;
  supplierSku?: string | null;
  gtin?: string | null;
  productName?: string | null;
  description?: string | null;
};

/**
 * The buyer's verdicts speak only for lines the StockX buyer serves. Partner stock, our shelf, Golden and lines with
 * a buy-source override are never cancelled on them, whatever the verdicts say.
 */
export function eolnLineServedByStockxBuyer(line: EolnLineKeys): boolean {
  return isGalaxusStxSupplierLine(line) && !galaxusLineWarehouseStockHint(line);
}

export type VerdictReading = { status: string; decidedAt: Date };

/** The trailing run of unbuyable verdicts (newest first) is old enough and has at least two readings. */
export function eolnEligible(verdicts: VerdictReading[], now: Date, minAgeMs: number): boolean {
  if (!verdicts.length) return false;
  const sorted = [...verdicts].sort((a, b) => b.decidedAt.getTime() - a.decidedAt.getTime());
  if (!EOLN_UNBUYABLE_STATUSES.has(sorted[0].status)) return false;
  let run = 0;
  let oldest = sorted[0].decidedAt;
  for (const v of sorted) {
    if (!EOLN_UNBUYABLE_STATUSES.has(v.status)) break;
    run += 1;
    oldest = v.decidedAt;
  }
  return run >= 2 && now.getTime() - oldest.getTime() >= minAgeMs;
}

export type ArrivalSent = Record<string, string>;

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/** The positions whose date changed since the last ORDR (keyed by GTIN-14, ISO day). */
export function arrivalChanges(last: ArrivalSent | null | undefined, next: ArrivalSent): Array<{ gtin: string; from: string | null; to: string }> {
  const out: Array<{ gtin: string; from: string | null; to: string }> = [];
  for (const [gtin, to] of Object.entries(next)) {
    const from = last?.[gtin] ?? null;
    if (from !== to) out.push({ gtin, from, to });
  }
  return out;
}

/** Arrival ranges → ISO day per GTIN-14, dropping dates already past. */
export function arrivalDays(arrivalByGtin: Record<string, { start: Date; end: Date }>, now: Date): ArrivalSent {
  const today = dayOf(now);
  const out: ArrivalSent = {};
  for (const [gtin, range] of Object.entries(arrivalByGtin)) {
    const key = toGtin14(gtin) ?? gtin;
    const to = dayOf(range.end ?? range.start);
    if (to <= today) continue;
    out[key] = to;
  }
  return out;
}

export function flag(name: string, defaultOn: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[name] ?? "").trim().toLowerCase();
  if (!raw) return defaultOn;
  return !["0", "false", "off", "no"].includes(raw);
}
