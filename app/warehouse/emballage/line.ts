import { awbLookupCandidates } from "@/app/scan/awbCodes";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import { isShelfPair } from "./pack";

/**
 * Parcels scanned one after the other without waiting (pure, no I/O). The order book this screen already holds says
 * which order a parcel number belongs to, so the scan is answered at once; the labels are made behind, a few at a
 * time, and come out of the printer in the order the parcels were scanned.
 */

// ───────────────────────────── Which order a parcel number belongs to ─────────────────────────────

export type ParcelIndex = ReadonlyMap<string, ShippingRow[]>;

/** Every open pair by its parcel number, in every form a label may print it. */
export function parcelIndex(rows: ShippingRow[]): ParcelIndex {
  const out = new Map<string, ShippingRow[]>();
  for (const r of rows) {
    for (const k of awbLookupCandidates(r.tracking)) {
      const at = out.get(k);
      if (at) at.push(r);
      else out.set(k, [r]);
    }
  }
  return out;
}

const digits = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
const COMING = new Set<ShippingRow["step"]>(["ARRIVED", "ON_THE_WAY", "OTHER_STOCK"]);

/**
 * The one open pair this parcel number was bought for. null when the book does not say it alone: unknown number, two
 * pairs in the parcel, a shelf pair, a cancelled purchase, or a product barcode. The server is asked then, as before.
 */
export function rowOfParcel(index: ParcelIndex, rows: ShippingRow[], code: string): ShippingRow | null {
  const hits = new Set<ShippingRow>();
  for (const k of awbLookupCandidates(code)) for (const r of index.get(k) ?? []) hits.add(r);
  if (hits.size !== 1) return null;
  const [row] = hits;
  if (isShelfPair(row) || !COMING.has(row.step)) return null;
  const n = /^\d{8,14}$/.test(code.trim()) ? digits(code) : "";
  if (n && rows.some((r) => digits(r.gtin) === n)) return null;
  return row;
}

// ───────────────────────────── Order of the prints ─────────────────────────────

export type Turn = {
  /** Resolves when every parcel scanned before this one has printed (or gave up), or after the longest wait. */
  mine(): Promise<void>;
  /** This parcel's papers are out (or will not come): the next one may print. Safe to call twice. */
  done(): void;
};

/** One turn per scan, taken when it is scanned: labels made at the same time still come out in scan order. */
export function printTurns(longestWaitMs = 30_000): { take(): Turn } {
  let last: Promise<void> = Promise.resolve();
  return {
    take() {
      const before = last;
      let done!: () => void;
      const own = new Promise<void>((r) => (done = r));
      last = Promise.all([before, own]).then(() => undefined);
      return {
        // A parcel that hangs (network) never holds the others for good.
        mine: () => {
          let timer: ReturnType<typeof setTimeout>;
          const enough = new Promise<void>((r) => (timer = setTimeout(r, longestWaitMs)));
          return Promise.race([before, enough]).finally(() => clearTimeout(timer));
        },
        done,
      };
    },
  };
}

/** At most `max` label requests at once, first come first served. `release` frees the place early (while waiting to print). */
export function slots(max: number): { run<T>(fn: (release: () => void) => Promise<T>): Promise<T> } {
  let free = max;
  const waiting: Array<() => void> = [];
  const give = () => {
    const next = waiting.shift();
    if (next) next();
    else free += 1;
  };
  return {
    async run(fn) {
      if (free > 0) free -= 1;
      else await new Promise<void>((r) => waiting.push(r));
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        give();
      };
      try {
        return await fn(release);
      } finally {
        release();
      }
    },
  };
}
