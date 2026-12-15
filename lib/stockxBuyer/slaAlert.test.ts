import { describe, expect, it } from "vitest";
import {
  EXPRESS_SLA_MS,
  STANDARD_SLA_MS,
  slaAction,
  slaCause,
  slaExceeded,
  slaFresh,
  slaNotifyId,
  slaPush,
  type SlaLine,
} from "./slaAlert";

const line = (over: Partial<SlaLine> = {}): SlaLine => ({
  key: "shopify:1",
  orderRef: "#1",
  title: "Shoe",
  express: false,
  createdAt: 0,
  cause: "margin",
  detail: null,
  ...over,
});

describe("slaCause", () => {
  it("maps buyer verdicts and ignores bought lines", () => {
    expect(slaCause("too_expensive", "margin")).toBe("margin");
    expect(slaCause("no_sellers", "oos_no_ask")).toBe("oos");
    expect(slaCause("needs_review", "slug")).toBe("no_slug");
    expect(slaCause("needs_review", "size_us_map")).toBe("no_size");
    expect(slaCause("not_stockx", "non_stockx")).toBe("not_stockx");
    expect(slaCause("bought", "bought")).toBeNull();
    expect(slaCause("held", "manual_hold")).toBeNull();
  });
});

describe("slaExceeded", () => {
  it("uses 3 h for express and 48 h for standard", () => {
    expect(EXPRESS_SLA_MS).toBe(3 * 3600_000);
    const now = STANDARD_SLA_MS + EXPRESS_SLA_MS;
    expect(slaExceeded(true, now - EXPRESS_SLA_MS, now)).toBe(true);
    expect(slaExceeded(true, now - EXPRESS_SLA_MS + 1000, now)).toBe(false);
    expect(slaExceeded(false, now - STANDARD_SLA_MS, now)).toBe(true);
    expect(slaExceeded(false, now - STANDARD_SLA_MS + 1000, now)).toBe(false);
  });
});

describe("slaFresh", () => {
  it("mails a line once per cause", () => {
    const now = STANDARD_SLA_MS + 10;
    const row = line({ createdAt: 1 });
    expect(slaFresh([row], [], now)).toEqual([row]);
    expect(slaFresh([row], [slaNotifyId(row.key, "margin")], now)).toEqual([]);
    expect(slaFresh([line({ cause: "oos", createdAt: 0 })], [slaNotifyId("shopify:1", "margin")], now)).toHaveLength(1);
    expect(slaAction("oos")).toMatch(/stock/i);
  });
});

describe("slaPush", () => {
  it("names the order, the age and the cause in words", () => {
    const p = slaPush({ key: "shopify:1", orderRef: "#8048", title: "Jordan 4", express: false, createdAt: 0, cause: "margin", detail: null }, 50 * 3600_000);
    expect(p.title).toBe("Pas achetée #8048");
    expect(p.message).toBe("Jordan 4\nDepuis 50 h : trop cher sur StockX.");
  });
});
