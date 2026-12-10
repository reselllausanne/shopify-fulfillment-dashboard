import { describe, expect, it } from "vitest";
import type { ShippingRow, ShippingStep } from "../shipping";
import { buildTvBoard, businessDaysBetweenDays, formatAge, isPastPromise, localDayNumber, localMinutes, nameAndSize, stageOf, type TvInput, type TvRow } from "../tvBoard";

// Thursday 10 December 2026, 11:00 in Zurich.
const NOW = Date.parse("2026-12-10T10:00:00Z");
const POLICY = { lateAfterBusinessDays: 10, lateAfterBusinessDaysExpress: 4 };
const GROUPS = [
  { code: "A", label: "Canal A" },
  { code: "B", label: "Canal B" },
];

let seq = 0;
const row = (step: ShippingStep, extra: Partial<TvRow> = {}): TvRow => {
  seq += 1;
  const base: ShippingRow = {
    channel: "A",
    channelLabel: "Canal A",
    orderRef: `#${seq}`,
    orderKey: String(seq),
    lineRef: `L${seq}`,
    productName: "Modèle",
    sizeLabel: "EU 42",
    gtin: null,
    sku: null,
    imageUrl: null,
    customerName: null,
    countryCode: "CH",
    express: false,
    orderDate: "2026-12-09T10:00:00Z",
    labelScreen: "/scan",
    key: `A:L${seq}:0`,
    unitNo: 1,
    unitCount: 1,
    step,
    pair: null,
    tracking: null,
    supplierRef: null,
    eta: null,
    late: false,
    ageDays: 1,
    purchasedAt: null,
    blocked: null,
    note: null,
  };
  return { ...base, ...extra };
};

const board = (input: Partial<TvInput>) => buildTvBoard({ rows: [], shipped: [], groups: GROUPS, groupOf: (c) => c.slice(0, 1), policy: POLICY, now: NOW, ...input });

describe("calendar of the warehouse (Europe/Zurich)", () => {
  it("changes day at local midnight, not at UTC midnight", () => {
    expect(localDayNumber(Date.parse("2026-12-09T22:59:00Z"))).toBe(localDayNumber(Date.parse("2026-12-09T08:00:00Z")));
    expect(localDayNumber(Date.parse("2026-12-09T23:00:00Z"))).toBe(localDayNumber(NOW));
    // Summer time: midnight is 22:00 UTC.
    expect(localDayNumber(Date.parse("2026-07-01T22:30:00Z")) - localDayNumber(Date.parse("2026-07-01T21:30:00Z"))).toBe(1);
    expect(localMinutes(NOW)).toBe(11 * 60);
  });

  it("counts working days, weekends left out", () => {
    const day = (s: string) => localDayNumber(Date.parse(`${s}T12:00:00Z`));
    expect(businessDaysBetweenDays(day("2026-12-04"), day("2026-12-07"))).toBe(1); // Friday → Monday
    expect(businessDaysBetweenDays(day("2026-12-05"), day("2026-12-06"))).toBe(0); // Saturday → Sunday
    expect(businessDaysBetweenDays(day("2026-11-26"), day("2026-12-10"))).toBe(10);
    expect(businessDaysBetweenDays(day("2026-12-10"), day("2026-12-10"))).toBe(0);
  });

  it("an order is late after the promised working days, sooner for express", () => {
    expect(isPastPromise("2026-11-26T09:00:00Z", false, POLICY, NOW)).toBe(false); // 10 working days: last day of the promise
    expect(isPastPromise("2026-11-25T09:00:00Z", false, POLICY, NOW)).toBe(true);
    // Ordered at 00:30 on the 26th in Zurich, still the 25th in UTC.
    expect(isPastPromise("2026-11-25T23:30:00Z", false, POLICY, NOW)).toBe(false);
    expect(isPastPromise("2026-12-04T09:00:00Z", true, POLICY, NOW)).toBe(false);
    expect(isPastPromise("2026-12-03T09:00:00Z", true, POLICY, NOW)).toBe(true);
    expect(isPastPromise("pas une date", false, POLICY, NOW)).toBe(false);
  });

  it("writes an age in minutes, hours under two days, days after", () => {
    expect(formatAge(20 * 60_000)).toBe("20 min");
    expect(formatAge(0)).toBe("1 min");
    expect(formatAge(7.9 * 3_600_000)).toBe("7 h");
    expect(formatAge(47 * 3_600_000)).toBe("47 h");
    expect(formatAge(48 * 3_600_000)).toBe("2 j");
    expect(formatAge(12.5 * 86_400_000)).toBe("12 j");
  });
});

describe("size of a line", () => {
  it("keeps the size the channel gives, and reads it at the end of the name when it gives none", () => {
    expect(nameAndSize("Essentials Tee (SS22)", "S")).toEqual({ name: "Essentials Tee (SS22)", size: "S" });
    expect(nameAndSize("Nike Air VaporMax Plus Cool Grey (42.5)", null)).toEqual({ name: "Nike Air VaporMax Plus Cool Grey", size: "42.5" });
    expect(nameAndSize("adidas Ultra Boost (43 1/3)", "")).toEqual({ name: "adidas Ultra Boost", size: "43 1/3" });
    expect(nameAndSize("Alo Yoga Half-Crew (xl)", null)).toEqual({ name: "Alo Yoga Half-Crew", size: "XL" });
    expect(nameAndSize("Chaussettes (39-42)", null).size).toBe("39-42");
  });

  it("does not take a season, a colour or a year for a size", () => {
    expect(nameAndSize("Essentials Tee (SS22)", null)).toEqual({ name: "Essentials Tee (SS22)", size: null });
    expect(nameAndSize("Hazbin Hotel Season 2 (2nd Edition)", null).size).toBeNull();
    expect(nameAndSize("Jordan 1 (2024)", null).size).toBeNull();
    expect(nameAndSize("NeeDoh Nice Cube Swirl", null)).toEqual({ name: "NeeDoh Nice Cube Swirl", size: null });
  });
});

describe("stage of one unit", () => {
  it("reads the shipping step, and the order book state when it knows more", () => {
    expect(stageOf({ step: "PICK", state: "IN_STOCK" })).toBe("PICK");
    expect(stageOf({ step: "PICK", state: "ORDERED" })).toBe("PICK"); // a shelf pair can serve it: nothing to buy
    expect(stageOf({ step: "PICK", state: "PICKED" })).toBe("PACK");
    expect(stageOf({ step: "PICK", state: "PACKED" })).toBe("PACK");
    expect(stageOf({ step: "ARRIVED", state: "ARRIVED" })).toBe("PACK");
    expect(stageOf({ step: "ON_THE_WAY", state: "IN_TRANSIT" })).toBe("ON_THE_WAY");
    expect(stageOf({ step: "TO_BUY", state: "ORDERED" })).toBe("TO_BUY");
    expect(stageOf({ step: "SUPPLIER_CANCELLED", state: "ORDERED" })).toBe("TO_BUY");
  });

  it("own stock without a label of ours is still a pair to fetch; another supplier's unit is nobody's here", () => {
    expect(stageOf({ step: "OTHER_STOCK", state: "IN_STOCK" })).toBe("PICK");
    expect(stageOf({ step: "OTHER_STOCK", state: "BOUGHT" })).toBeNull();
    expect(stageOf({ step: "OTHER_STOCK" })).toBeNull();
  });
});

describe("the wall screen", () => {
  it("counts pairs per stage and splits them by channel group", () => {
    const b = board({
      rows: [
        row("PICK"),
        row("PICK", { channel: "B" }),
        row("PICK", { state: "PICKED" }),
        row("ARRIVED", { channel: "B" }),
        row("ARRIVED", { channel: "B" }),
        row("ON_THE_WAY"),
        row("TO_BUY", { channel: "B" }),
        row("SUPPLIER_CANCELLED"),
        row("OTHER_STOCK", { channel: "B" }),
      ],
    });
    expect(b.counters.toPick).toEqual({ total: 2, split: [{ code: "A", label: "Canal A", count: 1 }, { code: "B", label: "Canal B", count: 1 }] });
    expect(b.counters.toPack.total).toBe(3);
    expect(b.counters.toPack.split.map((g) => g.count)).toEqual([1, 2]);
    expect(b.counters.toBuy.split.map((g) => g.count)).toEqual([1, 1]);
    expect(b.arrivals.onTheWay).toBe(1);
    expect(b.day).toBe("2026-12-10");
  });

  it("lists a channel outside the known groups after them, under its own name", () => {
    const b = board({ rows: [row("TO_BUY", { channel: "Zeta" })], groupOf: (c) => (c === "Zeta" ? "Zeta" : "A") });
    expect(b.counters.toBuy.split).toEqual([
      { code: "A", label: "Canal A", count: 0 },
      { code: "B", label: "Canal B", count: 0 },
      { code: "Zeta", label: "Zeta", count: 1 },
    ]);
  });

  it("counts late orders, not late pairs, and leaves out what another supplier ships", () => {
    const old = "2026-11-20T09:00:00Z";
    const b = board({
      rows: [
        row("TO_BUY", { orderRef: "#late", lineRef: "La", orderDate: old }),
        row("ARRIVED", { orderRef: "#late", lineRef: "Lb", orderDate: old }),
        row("ON_THE_WAY", { orderRef: "#late2", channel: "B", orderDate: old }),
        row("OTHER_STOCK", { orderRef: "#theirs", orderDate: old }),
        row("PICK", { orderRef: "#express", express: true, orderDate: "2026-12-03T09:00:00Z" }),
        row("PICK", { orderRef: "#fresh" }),
      ],
    });
    expect(b.counters.late.total).toBe(3);
    expect(b.counters.late.split.map((g) => g.count)).toEqual([2, 1]);
    expect(b.lines.filter((l) => l.late).map((l) => l.orderRef).sort()).toEqual(["#express", "#late", "#late", "#late2"]);
  });

  it("shows what can leave now first, the oldest order first, then the oldest of the rest", () => {
    const b = board({
      rows: [
        row("TO_BUY", { orderRef: "#buy-old", orderDate: "2026-10-01T09:00:00Z" }),
        row("ON_THE_WAY", { orderRef: "#way", orderDate: "2026-11-01T09:00:00Z" }),
        row("PICK", { orderRef: "#pick-new", orderDate: "2026-12-10T08:00:00Z" }),
        row("ARRIVED", { orderRef: "#pack-old", orderDate: "2026-12-01T09:00:00Z" }),
        row("PICK", { orderRef: "#pick-mid", orderDate: "2026-12-08T09:00:00Z", state: "PICKED" }),
      ],
    });
    expect(b.lines.map((l) => [l.orderRef, l.stageLabel, l.age])).toEqual([
      ["#pack-old", "À emballer", "9 j"],
      ["#pick-mid", "À emballer", "2 j"],
      ["#pick-new", "À prélever", "2 h"],
      ["#buy-old", "À acheter", "70 j"],
      ["#way", "En route", "39 j"],
    ]);
  });

  it("puts the pairs of one order line at one stage on one line, with the shelf of the pair to pick", () => {
    const pair = { unitId: "u1", shortRef: "u1", locationCode: "CH01-A-01-2", locationShortCode: "A12", ownerName: null, allocationId: null, imageUrl: null };
    const b = board({
      rows: [
        row("PICK", { orderRef: "#1", lineRef: "L", key: "A:L:0", pair: null }),
        row("PICK", { orderRef: "#1", lineRef: "L", key: "A:L:1", pair, imageUrl: "https://img/p.jpg" }),
        row("ARRIVED", { orderRef: "#1", lineRef: "L", key: "A:L:2" }),
      ],
    });
    expect(b.lines.map((l) => [l.stage, l.quantity, l.location, l.imageUrl])).toEqual([
      ["PACK", 1, null, null],
      ["PICK", 2, "A12", "https://img/p.jpg"],
    ]);
    expect(b.counters.toPick.total).toBe(2);
  });

  it("keeps twelve lines and says how many are left out", () => {
    const b = board({ rows: Array.from({ length: 15 }, () => row("ARRIVED")) });
    expect(b.lines).toHaveLength(12);
    expect(b.moreLines).toBe(3);
    expect(board({ rows: [row("PICK")], maxLines: 5 }).moreLines).toBe(0);
  });

  it("counts what left today and yesterday by the warehouse's own day, each unit once", () => {
    const b = board({
      shipped: [
        { unitKey: "u1", channel: "A", at: "2026-12-10T07:00:00Z" },
        { unitKey: "u1", channel: "A", at: "2026-12-10T09:00:00Z" }, // reopened and sent again: one pair
        { unitKey: "u2", channel: "B", at: "2026-12-09T23:30:00Z" }, // 00:30 today in Zurich
        { unitKey: "u3", channel: "B", at: "2026-12-09T08:00:00Z" }, // yesterday 09:00
        { unitKey: "u4", channel: "A", at: "2026-12-09T15:00:00Z" }, // yesterday 16:00, later than now
        { unitKey: "u1", channel: "A", at: "2026-12-09T10:00:00Z" }, // same unit, the day before: counted that day too
        { unitKey: "u5", channel: "A", at: "2026-12-08T12:00:00Z" }, // two days ago
        { unitKey: "u6", channel: "A", at: "2026-12-10T12:00:00Z" }, // a clock ahead of ours
        { unitKey: "u7", channel: "A", at: "n'importe quoi" },
      ],
    });
    expect(b.counters.shippedToday.total).toBe(2);
    expect(b.counters.shippedToday.split.map((g) => g.count)).toEqual([1, 1]);
    expect(b.throughput).toMatchObject({ today: 2, yesterday: 3, yesterdaySameTime: 2 });
    expect(b.throughput.yesterdaySplit.split.map((g) => g.count)).toEqual([2, 1]);
  });

  it("counts the pairs promised for today and tomorrow, and their parcels once", () => {
    const b = board({
      rows: [
        row("ON_THE_WAY", { eta: "2026-12-10T06:00:00Z", tracking: "1Z999" }),
        row("ON_THE_WAY", { eta: "2026-12-10T22:59:00Z", tracking: " 1z999 " }),
        row("ON_THE_WAY", { eta: "2026-12-10T12:00:00Z", tracking: null }),
        row("ON_THE_WAY", { eta: "2026-12-10T23:30:00Z", tracking: "JD01" }), // 00:30 tomorrow in Zurich
        row("ON_THE_WAY", { eta: "2026-12-12T10:00:00Z", tracking: "JD02" }),
        row("ON_THE_WAY", { eta: "2026-12-01T10:00:00Z", tracking: "JD03" }), // promise passed
        row("ON_THE_WAY", { eta: null }),
        row("ARRIVED", { eta: "2026-12-10T06:00:00Z", tracking: "JD04" }), // already here
      ],
    });
    expect(b.arrivals).toEqual({ today: { pairs: 3, parcels: 1 }, tomorrow: { pairs: 1, parcels: 1 }, onTheWay: 7 });
  });

  it("an empty warehouse gives zeros, not holes", () => {
    const b = board({});
    expect(b.counters.toPick).toEqual({ total: 0, split: [{ code: "A", label: "Canal A", count: 0 }, { code: "B", label: "Canal B", count: 0 }] });
    expect(b.lines).toEqual([]);
    expect(b.throughput).toMatchObject({ today: 0, yesterday: 0, yesterdaySameTime: 0 });
    expect(b.arrivals).toEqual({ today: { pairs: 0, parcels: 0 }, tomorrow: { pairs: 0, parcels: 0 }, onTheWay: 0 });
  });
});
