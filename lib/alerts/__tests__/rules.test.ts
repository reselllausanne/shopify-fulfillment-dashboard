import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, computeAlerts, configFromEnv, isExcluded, unitText } from "../rules";
import { DAY, HOUR, MIN } from "../time";
import type { AlertKind, Snapshot } from "../types";
import { CFG, NOW, ago, env, hAgo, loops, mAgo, snap, unit } from "./fixtures";

const run = (s: Snapshot) => computeAlerts(s, NOW, CFG);
const only = (s: Snapshot, kind: AlertKind) => run(s).filter((a) => a.kind === kind);
/** Level the single alert of a kind has, or 0 when none. */
const levelOf = (s: Snapshot, kind: AlertKind) => {
  const found = only(s, kind);
  expect(found.length).toBeLessThanOrEqual(1);
  return found[0]?.level ?? 0;
};

describe("TO_BUY", () => {
  const at = (h: number, express = false) => snap({ units: [unit({ state: "ORDERED", express, orderedAt: ago(h * HOUR) })] });
  it("is quiet below and exactly at 24 h, level 1 after, level 2 after 48 h", () => {
    expect(levelOf(at(23.9), "TO_BUY")).toBe(0);
    expect(levelOf(at(24), "TO_BUY")).toBe(0);
    expect(levelOf(at(24.1), "TO_BUY")).toBe(1);
    expect(levelOf(at(48), "TO_BUY")).toBe(1);
    expect(levelOf(at(48.1), "TO_BUY")).toBe(2);
  });
  it("is 3 h / 6 h for an express order, and urgent from level 1", () => {
    expect(levelOf(at(3, true), "TO_BUY")).toBe(0);
    expect(levelOf(at(3.1, true), "TO_BUY")).toBe(1);
    expect(levelOf(at(6.1, true), "TO_BUY")).toBe(2);
    const a = only(at(3.1, true), "TO_BUY")[0];
    expect(a).toMatchObject({ express: true, severity: "urgent", orderRef: "#8123" });
    expect(only(at(25), "TO_BUY")[0].severity).toBe("warn");
    expect(only(at(49), "TO_BUY")[0].severity).toBe("urgent");
  });
  it("ignores a pair with a purchase, and a purchase that fell through is another alert", () => {
    expect(only(snap({ units: [unit({ orderedAt: hAgo(30), supplierName: "STOCKX", supplierRef: "X1" })] }), "TO_BUY")).toEqual([]);
    const s = snap({ units: [unit({ orderedAt: hAgo(30), supplyCancelledAt: hAgo(30) })] });
    expect(only(s, "TO_BUY")).toEqual([]);
    expect(only(s, "REBUY_PENDING")).toHaveLength(1);
  });
  it("writes the line a person reads", () => {
    const s = snap({ units: [unit({ express: true, orderedAt: hAgo(9) })] });
    expect(only(s, "TO_BUY")[0].text).toBe("#8123 Dunk Low 42 (express) : pas acheté depuis 9 h");
  });
  it("keys by unit and level", () => {
    const u = unit({ express: true, orderedAt: hAgo(4) });
    expect(only(snap({ units: [u] }), "TO_BUY")[0].key).toBe(`TO_BUY:${u.id}:1`);
    expect(only(snap({ units: [{ ...u, orderedAt: hAgo(7) }] }), "TO_BUY")[0].key).toBe(`TO_BUY:${u.id}:2`);
  });
});

describe("REBUY_PENDING", () => {
  const at = (h: number, express = false) => snap({ units: [unit({ state: "ORDERED", express, orderedAt: hAgo(100), supplyCancelledAt: ago(h * HOUR) })] });
  it("is 4 h for express and 24 h otherwise, level 2 at double", () => {
    expect(levelOf(at(4, true), "REBUY_PENDING")).toBe(0);
    expect(levelOf(at(4.1, true), "REBUY_PENDING")).toBe(1);
    expect(levelOf(at(8.1, true), "REBUY_PENDING")).toBe(2);
    expect(levelOf(at(24), "REBUY_PENDING")).toBe(0);
    expect(levelOf(at(24.1), "REBUY_PENDING")).toBe(1);
    expect(levelOf(at(48.1), "REBUY_PENDING")).toBe(2);
  });
  it("counts from the cancellation, and a new cancellation is a new key", () => {
    const first = only(at(30), "REBUY_PENDING")[0];
    expect(first.since.getTime()).toBe(hAgo(30).getTime());
    const u = unit({ orderedAt: hAgo(100), supplyCancelledAt: hAgo(30) });
    const again = { ...u, supplyCancelledAt: hAgo(26) };
    const k1 = only(snap({ units: [u] }), "REBUY_PENDING")[0].key;
    const k2 = only(snap({ units: [again] }), "REBUY_PENDING")[0].key;
    expect(k1).not.toBe(k2);
    expect(k1.startsWith(`REBUY_PENDING:${u.id}@`)).toBe(true);
  });
});

describe("NO_TRACKING", () => {
  const at = (h: number, o = {}) => snap({ units: [unit({ state: "BOUGHT", supplierName: "STOCKX", supplierRef: "X1", purchasedAt: ago(h * HOUR), stateAt: ago(h * HOUR), ...o })] });
  it("rings after 48 h without a parcel number, level 2 after 96 h", () => {
    expect(levelOf(at(47.9), "NO_TRACKING")).toBe(0);
    expect(levelOf(at(48), "NO_TRACKING")).toBe(0);
    expect(levelOf(at(48.1), "NO_TRACKING")).toBe(1);
    expect(levelOf(at(96.1), "NO_TRACKING")).toBe(2);
  });
  it("is quiet once a number is known, or for another state", () => {
    expect(levelOf(at(60, { tracking: "1Z999" }), "NO_TRACKING")).toBe(0);
    expect(levelOf(at(60, { state: "IN_TRANSIT" }), "NO_TRACKING")).toBe(0);
  });
  it("falls back on the state date without a purchase date", () => {
    expect(levelOf(at(60, { purchasedAt: null }), "NO_TRACKING")).toBe(1);
  });
});

describe("STX_LATE", () => {
  const at = (h: number, state = "IN_TRANSIT") => snap({ units: [unit({ state, supplierName: "STOCKX", supplierRef: "X1", tracking: "T1", eta: ago(h * HOUR) })] });
  it("rings 24 h after the promised date, level 2 after 48 h", () => {
    expect(levelOf(at(23.9), "STX_LATE")).toBe(0);
    expect(levelOf(at(24), "STX_LATE")).toBe(0);
    expect(levelOf(at(24.1), "STX_LATE")).toBe(1);
    expect(levelOf(at(48.1), "STX_LATE")).toBe(2);
  });
  it("covers BOUGHT too, never an arrived pair, never a future date", () => {
    expect(levelOf(at(30, "BOUGHT"), "STX_LATE")).toBe(1);
    expect(levelOf(at(30, "ARRIVED"), "STX_LATE")).toBe(0);
    expect(levelOf(snap({ units: [unit({ state: "IN_TRANSIT", eta: new Date(NOW.getTime() + DAY) })] }), "STX_LATE")).toBe(0);
  });
});

describe("ARRIVED_NOT_SHIPPED", () => {
  const at = (h: number, o = {}) => snap({ units: [unit({ state: "ARRIVED", stateAt: ago(h * HOUR), ...o })] });
  it("is 24 h for a normal order, level 2 at 48 h", () => {
    expect(levelOf(at(24), "ARRIVED_NOT_SHIPPED")).toBe(0);
    expect(levelOf(at(24.1), "ARRIVED_NOT_SHIPPED")).toBe(1);
    expect(levelOf(at(48.1), "ARRIVED_NOT_SHIPPED")).toBe(2);
  });
  it("is 4 h for an express order", () => {
    expect(levelOf(at(4, { express: true }), "ARRIVED_NOT_SHIPPED")).toBe(0);
    expect(levelOf(at(4.1, { express: true }), "ARRIVED_NOT_SHIPPED")).toBe(1);
    expect(levelOf(at(8.1, { express: true }), "ARRIVED_NOT_SHIPPED")).toBe(2);
  });
  it("covers every state where the pair is here", () => {
    for (const state of ["ARRIVED", "IN_STOCK", "PICKED", "PACKED"]) expect(levelOf(at(30, { state }), "ARRIVED_NOT_SHIPPED")).toBe(1);
    expect(levelOf(at(30, { state: "BOUGHT" }), "ARRIVED_NOT_SHIPPED")).toBe(0);
    expect(levelOf(at(30, { state: "LABELLED" }), "ARRIVED_NOT_SHIPPED")).toBe(0);
  });
});

describe("NOT_CONFIRMED", () => {
  const at = (h: number, state = "LABELLED") => snap({ units: [unit({ state, stateAt: ago(h * HOUR) })] });
  it("rings 2 h after the label or the hand-over, level 2 after 4 h", () => {
    for (const state of ["LABELLED", "HANDED_OVER"]) {
      expect(levelOf(at(2, state), "NOT_CONFIRMED")).toBe(0);
      expect(levelOf(at(2.1, state), "NOT_CONFIRMED")).toBe(1);
      expect(levelOf(at(4.1, state), "NOT_CONFIRMED")).toBe(2);
    }
    expect(levelOf(at(5, "CONFIRMED"), "NOT_CONFIRMED")).toBe(0);
  });
  it("says which step is missing", () => {
    expect(only(at(3), "NOT_CONFIRMED")[0].text).toBe("#8123 Dunk Low 42 : étiquette faite, expédition non confirmée depuis 3 h");
    expect(only(at(3, "HANDED_OVER"), "NOT_CONFIRMED")[0].text).toBe("#8123 Dunk Low 42 : remis au transporteur, canal pas prévenu depuis 3 h");
  });
  const delr = (m: number, status: "PENDING" | "ERROR" = "PENDING") => snap({ shipmentsDelr: [{ id: "s1", orderRef: "215509412", status, trackingNumber: "99.00.1", since: mAgo(m) }] });
  it("also rings for a Galaxus DELR still pending or in error 60 min after the label", () => {
    expect(levelOf(delr(60), "NOT_CONFIRMED")).toBe(0);
    expect(levelOf(delr(61), "NOT_CONFIRMED")).toBe(1);
    expect(levelOf(delr(121), "NOT_CONFIRMED")).toBe(2);
    expect(only(delr(61, "ERROR"), "NOT_CONFIRMED")[0].text).toBe("G215509412 : confirmation Galaxus (DELR) en erreur depuis 1 h");
    expect(only(delr(90), "NOT_CONFIRMED")[0].key).toBe("NOT_CONFIRMED:delr-s1:1");
  });
});

describe("GALAXUS_PROMISE", () => {
  const gx = (end: Date | null, o = {}) => {
    const u = unit({ channel: "GALAXUS_DIRECT", orderRef: "215509412", state: "ORDERED", lineRef: "line-1", orderedAt: hAgo(80), ...o });
    return snap({ units: [u], galaxusLines: { "line-1": { arrivalDateEnd: end } } });
  };
  it("rings level 1 two days before the promised end, level 2 once it has passed", () => {
    const end = (h: number) => new Date(NOW.getTime() + h * HOUR);
    expect(levelOf(gx(end(49)), "GALAXUS_PROMISE")).toBe(0);
    expect(levelOf(gx(end(48)), "GALAXUS_PROMISE")).toBe(0);
    expect(levelOf(gx(end(47)), "GALAXUS_PROMISE")).toBe(1);
    expect(levelOf(gx(end(1)), "GALAXUS_PROMISE")).toBe(1);
    expect(levelOf(gx(end(-1)), "GALAXUS_PROMISE")).toBe(2);
    expect(only(gx(end(-1)), "GALAXUS_PROMISE")[0].severity).toBe("urgent");
  });
  it("is quiet without a promised date (normal order), and for a non-Galaxus or a left unit", () => {
    expect(levelOf(gx(null), "GALAXUS_PROMISE")).toBe(0);
    expect(levelOf(gx(hAgo(5), { channel: "SHOPIFY" }), "GALAXUS_PROMISE")).toBe(0);
    expect(levelOf(gx(hAgo(5), { state: "LABELLED" }), "GALAXUS_PROMISE")).toBe(0);
  });
  it("does not ring an express order before its first 24 h, then follows the promise", () => {
    const soon = new Date(NOW.getTime() + 6 * HOUR);
    expect(levelOf(gx(soon, { express: true, orderedAt: hAgo(23) }), "GALAXUS_PROMISE")).toBe(0);
    expect(levelOf(gx(soon, { express: true, orderedAt: hAgo(25) }), "GALAXUS_PROMISE")).toBe(1);
    expect(levelOf(gx(null, { express: true, orderedAt: hAgo(25) }), "GALAXUS_PROMISE")).toBe(1);
    expect(levelOf(gx(hAgo(1), { express: true, orderedAt: hAgo(23) }), "GALAXUS_PROMISE")).toBe(2);
    expect(only(gx(soon, { express: true, orderedAt: hAgo(25) }), "GALAXUS_PROMISE")[0].express).toBe(true);
  });
  it("says the promised day", () => {
    const end = new Date("2026-12-11T10:00:00.000Z");
    expect(only(gx(end), "GALAXUS_PROMISE")[0].text).toContain("promise le 11.12");
  });
});

describe("BUYER_HALTED", () => {
  const waiting = unit({ state: "ORDERED", orderedAt: mAgo(10) });
  const halted = (h: number, units = [waiting]) => snap({ units, halt: { since: ago(h * HOUR), reason: "card declined" } });
  it("needs the halt to last more than 2 h and a pair waiting to be bought", () => {
    expect(levelOf(halted(1.9), "BUYER_HALTED")).toBe(0);
    expect(levelOf(halted(2), "BUYER_HALTED")).toBe(0);
    expect(levelOf(halted(2.1), "BUYER_HALTED")).toBe(1);
    expect(levelOf(halted(4.1), "BUYER_HALTED")).toBe(2);
    expect(levelOf(halted(5, []), "BUYER_HALTED")).toBe(0);
    expect(levelOf(snap({ units: [waiting] }), "BUYER_HALTED")).toBe(0);
  });
  it("does not count a pair already bought, or being re-bought, as waiting", () => {
    expect(levelOf(halted(5, [unit({ state: "BOUGHT", supplierRef: "X" })]), "BUYER_HALTED")).toBe(0);
    expect(only(halted(5), "BUYER_HALTED")[0].text).toBe("acheteur en halt depuis 5 h, 1 paire à acheter");
    expect(only(halted(5, [waiting, unit({ orderedAt: mAgo(5) })]), "BUYER_HALTED")[0].text).toContain("2 paires");
  });
});

describe("BOOK_SYNC_STALE", () => {
  const book = (o: object, startedMin = 600) => snap({ heartbeats: { startedAt: mAgo(startedMin), loops: loops({ orderbook: { enabled: true, ...o } }) } });
  it("rings when the book was not read for more than 15 min, level 2 after 30 min", () => {
    expect(levelOf(book({ lastAt: mAgo(15) }), "BOOK_SYNC_STALE")).toBe(0);
    expect(levelOf(book({ lastAt: mAgo(16) }), "BOOK_SYNC_STALE")).toBe(1);
    expect(levelOf(book({ lastAt: mAgo(31) }), "BOOK_SYNC_STALE")).toBe(2);
  });
  it("counts from the start of the worker when it never read", () => {
    expect(levelOf(book({ lastAt: null }, 10), "BOOK_SYNC_STALE")).toBe(0);
    expect(levelOf(book({ lastAt: null }, 16), "BOOK_SYNC_STALE")).toBe(1);
  });
  it("rings for a channel failing 3 passes in a row, level 2 at 6", () => {
    const fresh = { lastAt: mAgo(1) };
    expect(run(book({ ...fresh, failStreaks: { shopify: 2 } }))).toEqual([]);
    const a = run(book({ ...fresh, failStreaks: { shopify: 3 } }));
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ kind: "BOOK_SYNC_STALE", level: 1, key: "BOOK_SYNC_STALE:channel-shopify:1", text: "carnet : shopify illisible depuis 3 passages" });
    expect(run(book({ ...fresh, failStreaks: { shopify: 6 } }))[0].level).toBe(2);
  });
  it("stays quiet when the loop is not switched on", () => {
    expect(run(snap({ heartbeats: { startedAt: hAgo(10), loops: loops() } }))).toEqual([]);
  });
});

describe("LOOP_SILENT", () => {
  const loop = (name: "stockxSync" | "mail" | "inbound", min: number | null, enabled = true) => snap({ heartbeats: { startedAt: mAgo(90), loops: loops({ [name]: { enabled, lastAt: min === null ? null : mAgo(min) } }) } });
  it("is twice the interval: StockX 60 min -> 120, mails and inbound 30 -> 60", () => {
    expect(levelOf(loop("stockxSync", 119), "LOOP_SILENT")).toBe(0);
    expect(levelOf(loop("stockxSync", 120), "LOOP_SILENT")).toBe(0);
    expect(levelOf(loop("stockxSync", 121), "LOOP_SILENT")).toBe(1);
    expect(levelOf(loop("stockxSync", 241), "LOOP_SILENT")).toBe(2);
    expect(levelOf(loop("mail", 61), "LOOP_SILENT")).toBe(1);
    expect(levelOf(loop("mail", 59), "LOOP_SILENT")).toBe(0);
    expect(levelOf(loop("inbound", 61), "LOOP_SILENT")).toBe(1);
    expect(levelOf(loop("inbound", 121), "LOOP_SILENT")).toBe(2);
  });
  it("counts from the process start when the loop never ran, and ignores a switched-off loop", () => {
    expect(levelOf(loop("mail", null), "LOOP_SILENT")).toBe(1);
    expect(levelOf(loop("mail", 500, false), "LOOP_SILENT")).toBe(0);
  });
  it("follows the loop's own interval setting", () => {
    const cfg = configFromEnv(env({ ORDERBOOK_MAIL_TRACKING_INTERVAL_MS: String(60 * MIN) }));
    expect(computeAlerts(loop("mail", 100), NOW, cfg)).toEqual([]);
    expect(computeAlerts(loop("mail", 121), NOW, cfg)).toHaveLength(1);
  });
});

describe("FEED_FAILED", () => {
  const run1 = (finishedH: number | null, success: boolean, scope = "stock") => ({ scope, startedAt: hAgo((finishedH ?? 1) + 0.2), finishedAt: finishedH === null ? null : hAgo(finishedH), success, errorMessage: success ? null : "boom" });
  const feed = (...runs: Array<ReturnType<typeof run1>>) => snap({ feedRuns: runs });
  it("rings when the last finished run failed", () => {
    const a = only(feed(run1(1, false), run1(2, true)), "FEED_FAILED");
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ level: 1, key: "FEED_FAILED:feed:1" });
    expect(a[0].text).toContain("en échec");
  });
  it("rings when nothing succeeded for more than 6 h, level 2 after 12 h", () => {
    expect(levelOf(feed(run1(5.9, true)), "FEED_FAILED")).toBe(0);
    expect(levelOf(feed(run1(6, true)), "FEED_FAILED")).toBe(0);
    expect(levelOf(feed(run1(6.1, true)), "FEED_FAILED")).toBe(1);
    expect(levelOf(feed(run1(12.1, true)), "FEED_FAILED")).toBe(2);
    expect(only(feed(run1(7, true)), "FEED_FAILED")[0].text).toBe("aucun export Galaxus réussi depuis 7 h");
  });
  it("ignores a run still in progress and says nothing without any run", () => {
    expect(levelOf(feed(run1(null, false), run1(1, true)), "FEED_FAILED")).toBe(0);
    expect(levelOf(feed(), "FEED_FAILED")).toBe(0);
    expect(levelOf(feed(run1(0.5, true), run1(3, false)), "FEED_FAILED")).toBe(0);
  });
});

describe("JOB_STALE", () => {
  const job = (name: string, h: number) => ({ jobName: name, finishedAt: hAgo(h), success: true });
  it("rings when delr-retry or shopify-order-sync did not finish for 3 h, level 2 at 6 h", () => {
    expect(levelOf(snap({ jobRuns: [job("ops-delr-retry", 3)] }), "JOB_STALE")).toBe(0);
    expect(levelOf(snap({ jobRuns: [job("ops-delr-retry", 3.1)] }), "JOB_STALE")).toBe(1);
    expect(levelOf(snap({ jobRuns: [job("ops-shopify-order-sync", 6.1)] }), "JOB_STALE")).toBe(2);
  });
  it("judges each job by its last run, and ignores a job with no run on record", () => {
    const s = snap({ jobRuns: [job("ops-delr-retry", 10), job("ops-delr-retry", 0.5), job("ops-shopify-order-sync", 4)] });
    const a = only(s, "JOB_STALE");
    expect(a.map((x) => x.key)).toEqual(["JOB_STALE:ops-shopify-order-sync:1"]);
    expect(a[0].text).toBe("tâche shopify-order-sync sans passage depuis 4 h");
    expect(only(snap({ jobRuns: [job("ops-other", 50)] }), "JOB_STALE")).toEqual([]);
  });
});

describe("ORDER_NOT_IN_BOOK", () => {
  const book = { startedAt: hAgo(10), loops: loops({ orderbook: { enabled: true, lastAt: mAgo(1) } }) };
  const missing = (h: number, o = {}) => snap({ heartbeats: book, missingOrders: [{ channel: "SHOPIFY", subjectId: "S1", orderRef: "#9001", createdAt: ago(h * HOUR), express: false, ...o }] });
  it("rings 2 h after a paid order that the book never got, level 2 after 4 h", () => {
    expect(levelOf(missing(2), "ORDER_NOT_IN_BOOK")).toBe(0);
    expect(levelOf(missing(2.1), "ORDER_NOT_IN_BOOK")).toBe(1);
    expect(levelOf(missing(4.1), "ORDER_NOT_IN_BOOK")).toBe(2);
    expect(only(missing(3), "ORDER_NOT_IN_BOOK")[0].text).toBe("#9001 : commande payée absente du carnet depuis 3 h");
  });
  it("stops chasing after 72 h, handles Galaxus and express, and needs the book loop", () => {
    expect(levelOf(missing(73), "ORDER_NOT_IN_BOOK")).toBe(0);
    const g = only(missing(3, { channel: "GALAXUS", subjectId: "Guuid", orderRef: "215509412", express: true }), "ORDER_NOT_IN_BOOK")[0];
    expect(g).toMatchObject({ express: true, severity: "urgent", key: "ORDER_NOT_IN_BOOK:Guuid:1" });
    expect(g.text).toBe("G215509412 (express) : commande absente du carnet depuis 3 h");
    expect(levelOf({ ...missing(3), heartbeats: { startedAt: hAgo(10), loops: loops() } }, "ORDER_NOT_IN_BOOK")).toBe(0);
  });
});

describe("exclusions", () => {
  const stale = { state: "ORDERED", orderedAt: hAgo(100) };
  it("never alerts on NER_ lines, by sku and not by channel", () => {
    expect(run(snap({ units: [unit({ ...stale, sku: "NER_12345" })] }))).toEqual([]);
    expect(run(snap({ units: [unit({ ...stale, sku: "ner_12345", channel: "GALAXUS_DIRECT" })] }))).toEqual([]);
    expect(run(snap({ units: [unit({ ...stale, sku: " NER_9 ", channel: "SHOPIFY" })] }))).toEqual([]);
    // A Galaxus line that is not NER is ours (depositors' stock included).
    expect(run(snap({ units: [unit({ ...stale, sku: "GX-77", channel: "GALAXUS_WAREHOUSE" })] }))).toHaveLength(1);
    expect(run(snap({ units: [unit({ ...stale, sku: null })] }))).toHaveLength(1);
    expect(run(snap({ units: [unit({ ...stale, sku: "ANER_1" })] }))).toHaveLength(1);
  });
  it("never alerts on Decathlon", () => {
    expect(run(snap({ units: [unit({ ...stale, channel: "DECATHLON" })] }))).toEqual([]);
    expect(isExcluded({ channel: "DECATHLON", sku: null })).toBe(true);
    expect(isExcluded({ channel: "GALAXUS_DIRECT", sku: "NER_1" })).toBe(true);
    expect(isExcluded({ channel: "SHOPIFY", sku: "NER" })).toBe(false);
  });
});

describe("the alert itself", () => {
  it("keeps every text under 100 characters, shortening the product name", () => {
    const long = unit({ express: true, orderedAt: hAgo(50), productName: "Air Jordan 1 Retro High OG University Blue Limited Collector Edition Pack", sizeLabel: "EU 42 2/3" });
    const text = only(snap({ units: [long] }), "TO_BUY")[0].text;
    expect(text.length).toBeLessThanOrEqual(100);
    expect(text.startsWith("#8123 Air Jordan 1")).toBe(true);
    expect(text).toContain("EU 42 2/3 (express) : pas acheté depuis 2 j");
    expect(unitText({ channel: "SHOPIFY", orderRef: "#1", productName: "x".repeat(300), sizeLabel: null, express: false }, "p".repeat(200)).length).toBeLessThanOrEqual(100);
  });
  it("tags the channel in two characters", () => {
    const g = unit({ channel: "GALAXUS_WAREHOUSE", orderRef: "215509412", orderedAt: hAgo(30) });
    expect(only(snap({ units: [g] }), "TO_BUY")[0].text.startsWith("G215509412 ")).toBe(true);
  });
  it("sorts express first, then the higher level, then the oldest", () => {
    const a = unit({ orderedAt: hAgo(30), orderRef: "#1" });
    const b = unit({ orderedAt: hAgo(60), orderRef: "#2" });
    const c = unit({ orderedAt: hAgo(5), express: true, orderRef: "#3" });
    const refs = run(snap({ units: [a, b, c] })).map((x) => x.orderRef);
    expect(refs).toEqual(["#3", "#2", "#1"]);
  });
  it("returns nothing when nothing is late", () => {
    expect(run(snap({ units: [unit({ orderedAt: mAgo(30) })] }))).toEqual([]);
  });
});

describe("configuration from the environment", () => {
  it("keeps the defaults without ALERTS_*", () => {
    expect(configFromEnv(env())).toEqual(DEFAULT_CONFIG);
  });
  it("moves a threshold, ignores a bad value", () => {
    const cfg = configFromEnv(env({ ALERTS_TO_BUY_H: "12", ALERTS_TO_BUY_EXPRESS_H: "oops", ALERTS_DELR_MIN: "-5", ALERTS_DIGEST_AT: "08:15", ALERTS_QUIET_START: "23", ALERTS_QUIET_END: "6", ALERTS_MAX_PUSH: "3" }));
    expect(cfg).toMatchObject({ toBuyH: 12, toBuyExpressH: 3, delrMin: 60, digestHour: 8, digestMinute: 15, quietStartH: 23, quietEndH: 6, maxPushPerTick: 3 });
    const s = snap({ units: [unit({ orderedAt: hAgo(13) })] });
    expect(computeAlerts(s, NOW, cfg)).toHaveLength(1);
    expect(computeAlerts(s, NOW, DEFAULT_CONFIG)).toHaveLength(0);
  });
  it("reads the loops' own intervals", () => {
    const cfg = configFromEnv(env({ ORDERBOOK_STOCKX_SYNC_INTERVAL_MS: String(30 * MIN), STOCKX_INBOUND_SYNC_INTERVAL_MS: String(1 * MIN) }));
    expect(cfg.loopIntervalMin.stockxSync).toBe(30);
    // The loop itself never runs faster than 5 min.
    expect(cfg.loopIntervalMin.inbound).toBe(5);
  });
});
