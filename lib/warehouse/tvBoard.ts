import type { ShippingRow } from "./shipping";

/**
 * The wall screen of the warehouse: what has to leave, what left, what is late, what arrives.
 *
 * Pure. The application gives the rows of the shipping screen (one per unit still to ship, with the state the
 * order book holds for each), the units that left in the last two days, and how it groups its channels. Nothing
 * here reads a table or names a channel.
 *
 *   PICK        a pair waits on a shelf for this unit
 *   PACK        the pair is in hand (bought pair arrived, or shelf pair picked): it waits for its parcel
 *   ON_THE_WAY  bought, not here yet
 *   TO_BUY      sold with no pair anywhere
 *
 * Units another supplier ships itself belong to none of these and are counted nowhere.
 */

export type TvStage = "PICK" | "PACK" | "ON_THE_WAY" | "TO_BUY";

export const TV_STAGE_LABEL: Record<TvStage, string> = {
  PICK: "À prélever",
  PACK: "À emballer",
  ON_THE_WAY: "En route",
  TO_BUY: "À acheter",
};

/** A shipping row with the state the order book holds for the unit, when it is known. */
export type TvRow = ShippingRow & { state?: string | null };

/** How the application folds its channels for the screen (one code, the words a person reads). */
export type TvGroup = { code: string; label: string };

export type TvCount = { total: number; split: (TvGroup & { count: number })[] };

/** A unit that left: the moment the order book learned it. */
export type TvShipped = { unitKey: string; channel: string; at: string };

export type TvLine = {
  key: string;
  group: string;
  channelLabel: string;
  orderRef: string;
  productName: string;
  sizeLabel: string | null;
  imageUrl: string | null;
  /** Pairs of this order line at this stage. */
  quantity: number;
  express: boolean;
  orderDate: string;
  ageHours: number;
  /** "7 h" under two days, "12 j" after. */
  age: string;
  stage: TvStage;
  stageLabel: string;
  /** Shelf of the pair to pick, when one is known. */
  location: string | null;
  late: boolean;
};

export type TvArrivals = { pairs: number; parcels: number };

export type TvBoard = {
  at: string;
  day: string;
  counters: {
    /** Pairs. */
    toPick: TvCount;
    toPack: TvCount;
    shippedToday: TvCount;
    toBuy: TvCount;
    /** Orders, not pairs: an order with three late pairs is one late order. */
    late: TvCount;
  };
  lines: TvLine[];
  /** Lines that did not fit on the screen. */
  moreLines: number;
  throughput: { today: number; yesterday: number; yesterdaySameTime: number; yesterdaySplit: TvCount };
  arrivals: { today: TvArrivals; tomorrow: TvArrivals; onTheWay: number };
  /** The door: parcels handed to the carrier today, parcels labelled but still here, and the daily deadline. */
  departure?: { deadline: string; minutesLeft: number; handedOver: number; toHandOver: number };
};

export type TvPolicy = {
  /** Working days after which an order not gone is late. */
  lateAfterBusinessDays: number;
  lateAfterBusinessDaysExpress: number;
};

export type TvInput = {
  rows: TvRow[];
  shipped: TvShipped[];
  groups: TvGroup[];
  /** Group code of a channel; a code absent from `groups` is listed after them under its own name. */
  groupOf: (channel: string) => string;
  policy: TvPolicy;
  now: number;
  timeZone?: string;
  maxLines?: number;
};

const HOUR = 3_600_000;
const DAY = 86_400_000;
export const TV_TIME_ZONE = "Europe/Zurich";
export const TV_MAX_LINES = 12;

// ───────────────────────────── Calendar ─────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, timeZone: string): Record<string, number> {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, f);
  }
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/** The calendar day of an instant where the warehouse is, as a day number (days since 1970-01-01). */
export function localDayNumber(ms: number, timeZone: string = TV_TIME_ZONE): number {
  const p = parts(ms, timeZone);
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY);
}

/** Minutes since midnight where the warehouse is. */
export function localMinutes(ms: number, timeZone: string = TV_TIME_ZONE): number {
  const p = parts(ms, timeZone);
  return p.hour * 60 + p.minute;
}

const dayKey = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);

/** Working days (Monday to Friday) after the first day, up to and including the last. */
export function businessDaysBetweenDays(fromDay: number, toDay: number): number {
  let n = 0;
  for (let d = fromDay + 1; d <= toDay; d += 1) {
    const weekday = (((d + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday; 0 = Sunday
    if (weekday !== 0 && weekday !== 6) n += 1;
  }
  return n;
}

/** Pure: the order was promised gone by now (working days since the order, shorter for express). */
export function isPastPromise(orderDate: string, express: boolean, policy: TvPolicy, now: number, timeZone: string = TV_TIME_ZONE): boolean {
  const ordered = Date.parse(orderDate);
  if (Number.isNaN(ordered)) return false;
  const limit = express ? policy.lateAfterBusinessDaysExpress : policy.lateAfterBusinessDays;
  return businessDaysBetweenDays(localDayNumber(ordered, timeZone), localDayNumber(now, timeZone)) > limit;
}

/** "45 min", "7 h" under two days, "12 j" after: readable from the other end of the room. */
export function formatAge(ms: number): string {
  const hours = Math.max(0, ms) / HOUR;
  if (hours < 1) return `${Math.max(1, Math.floor(hours * 60))} min`;
  if (hours < 48) return `${Math.floor(hours)} h`;
  return `${Math.floor(hours / 24)} j`;
}

const SIZE_IN_NAME = /\s*\((\d{1,3}(?:[.,]\d)?(?: \d\/\d)?(?:-\d{1,3})?|X{0,3}[SML]|[2-5]XL|OS|TU)\)\s*$/i;

/**
 * Pure: some channels write the size at the end of the name ("Air Max Plus (42.5)") and give no size of its own.
 * The size is then read there, and the name loses it. A size given by the channel is never second-guessed.
 */
export function nameAndSize(productName: string, sizeLabel: string | null): { name: string; size: string | null } {
  const given = String(sizeLabel ?? "").trim();
  if (given) return { name: productName, size: given };
  const m = SIZE_IN_NAME.exec(productName);
  if (!m) return { name: productName, size: null };
  return { name: productName.slice(0, m.index).trim(), size: m[1].toUpperCase() };
}

// ───────────────────────────── Stages ─────────────────────────────

/** Pure: where one unit stands for the people in the warehouse; null when it is not theirs to handle. */
export function stageOf(r: Pick<TvRow, "step" | "state">): TvStage | null {
  if (r.state === "PICKED" || r.state === "PACKED" || r.step === "ARRIVED") return "PACK";
  // The channel says our own stock serves it: a pair to fetch, with or without a label of ours on it.
  if (r.step === "PICK" || r.state === "IN_STOCK") return "PICK";
  if (r.step === "ON_THE_WAY") return "ON_THE_WAY";
  if (r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED") return "TO_BUY";
  return null;
}

function counter(groups: TvGroup[], groupOf: (channel: string) => string) {
  const counts = new Map<string, number>();
  return {
    add(channel: string, n = 1) {
      const g = groupOf(channel);
      counts.set(g, (counts.get(g) ?? 0) + n);
    },
    done(): TvCount {
      const known = new Set(groups.map((g) => g.code));
      const extra = [...counts.keys()].filter((c) => !known.has(c)).sort();
      const split = [...groups, ...extra.map((code) => ({ code, label: code }))].map((g) => ({ ...g, count: counts.get(g.code) ?? 0 }));
      return { total: split.reduce((s, g) => s + g.count, 0), split };
    },
  };
}

const WORK: readonly TvStage[] = ["PICK", "PACK"];

/**
 * Pure: the whole screen.
 *
 * The list shows first what can leave now (to pick, to pack), the oldest order first, then the oldest of the
 * rest when room is left. Pairs of one order line at the same stage share a line.
 */
export function buildTvBoard(input: TvInput): TvBoard {
  const { rows, shipped, groups, groupOf, policy, now } = input;
  const timeZone = input.timeZone ?? TV_TIME_ZONE;
  const maxLines = input.maxLines ?? TV_MAX_LINES;
  const today = localDayNumber(now, timeZone);
  const count = () => counter(groups, groupOf);

  const toPick = count();
  const toPack = count();
  const toBuy = count();
  const late = count();
  const lateOrders = new Set<string>();
  const lines = new Map<string, TvLine>();
  const arrivals = { today: { pairs: 0, parcels: new Set<string>() }, tomorrow: { pairs: 0, parcels: new Set<string>() } };
  let onTheWay = 0;

  for (const r of rows) {
    const stage = stageOf(r);
    if (!stage) continue;
    if (stage === "PICK") toPick.add(r.channel);
    else if (stage === "PACK") toPack.add(r.channel);
    else if (stage === "TO_BUY") toBuy.add(r.channel);
    else {
      onTheWay += 1;
      const eta = r.eta ? Date.parse(r.eta) : NaN;
      const due = Number.isNaN(eta) ? null : localDayNumber(eta, timeZone) - today;
      const bucket = due === 0 ? arrivals.today : due === 1 ? arrivals.tomorrow : null;
      if (bucket) {
        bucket.pairs += 1;
        if (r.tracking) bucket.parcels.add(r.tracking.trim().toUpperCase());
      }
    }

    const isLate = isPastPromise(r.orderDate, r.express, policy, now, timeZone);
    const orderKey = `${r.channel}:${r.orderRef}`;
    if (isLate && !lateOrders.has(orderKey)) {
      lateOrders.add(orderKey);
      late.add(r.channel);
    }

    const key = `${r.channel}:${r.lineRef}:${stage}`;
    const line = lines.get(key);
    if (line) {
      line.quantity += 1;
      line.location ??= stage === "PICK" ? (r.pair?.locationShortCode ?? r.pair?.locationCode ?? null) : null;
      line.imageUrl ??= r.imageUrl;
      continue;
    }
    const ordered = Date.parse(r.orderDate);
    const ageMs = Number.isNaN(ordered) ? 0 : Math.max(0, now - ordered);
    const { name, size } = nameAndSize(r.productName, r.sizeLabel);
    lines.set(key, {
      key,
      group: groupOf(r.channel),
      channelLabel: r.channelLabel,
      orderRef: r.orderRef,
      productName: name,
      sizeLabel: size,
      imageUrl: r.imageUrl,
      quantity: 1,
      express: r.express,
      orderDate: r.orderDate,
      ageHours: Math.floor(ageMs / HOUR),
      age: formatAge(ageMs),
      stage,
      stageLabel: TV_STAGE_LABEL[stage],
      location: stage === "PICK" ? (r.pair?.locationShortCode ?? r.pair?.locationCode ?? null) : null,
      late: isLate,
    });
  }

  const ordered = [...lines.values()].sort(
    (a, b) =>
      Number(WORK.includes(b.stage)) - Number(WORK.includes(a.stage)) ||
      a.orderDate.localeCompare(b.orderDate) ||
      Number(b.express) - Number(a.express) ||
      a.key.localeCompare(b.key)
  );

  // A unit leaves once: reopened and sent again the same day, it is still one pair out of the door.
  const shippedToday = count();
  const shippedYesterday = count();
  let yesterdaySameTime = 0;
  const minutesNow = localMinutes(now, timeZone);
  const seen = new Set<string>();
  for (const s of [...shipped].sort((a, b) => a.at.localeCompare(b.at))) {
    const at = Date.parse(s.at);
    if (Number.isNaN(at) || at > now) continue;
    const day = localDayNumber(at, timeZone);
    if (day !== today && day !== today - 1) continue;
    const key = `${day}:${s.unitKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (day === today) shippedToday.add(s.channel);
    else {
      shippedYesterday.add(s.channel);
      if (localMinutes(at, timeZone) <= minutesNow) yesterdaySameTime += 1;
    }
  }
  const shippedTodayCount = shippedToday.done();
  const yesterdaySplit = shippedYesterday.done();

  return {
    at: new Date(now).toISOString(),
    day: dayKey(today),
    counters: { toPick: toPick.done(), toPack: toPack.done(), shippedToday: shippedTodayCount, toBuy: toBuy.done(), late: late.done() },
    lines: ordered.slice(0, maxLines),
    moreLines: Math.max(0, ordered.length - maxLines),
    throughput: { today: shippedTodayCount.total, yesterday: yesterdaySplit.total, yesterdaySameTime, yesterdaySplit },
    arrivals: {
      today: { pairs: arrivals.today.pairs, parcels: arrivals.today.parcels.size },
      tomorrow: { pairs: arrivals.tomorrow.pairs, parcels: arrivals.tomorrow.parcels.size },
      onTheWay,
    },
  };
}
