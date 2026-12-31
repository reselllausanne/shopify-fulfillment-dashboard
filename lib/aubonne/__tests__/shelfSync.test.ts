import { describe, expect, it } from "vitest";
import { checksToTell, checkOpenUntil, shelfMessage } from "@/lib/aubonne/shelfSync";
import { pendingWaitUntil, type ShelfCheck, type ShelfChecks } from "@/lib/aubonne/shelfStore";

const NOW = Date.parse("2026-12-29T07:10:00Z"); // 08:10 in Zurich
const check = (o: Partial<ShelfCheck> = {}): ShelfCheck => ({ lineId: "l1", status: "pending", orderRef: "218810280", title: "Nike Zoom Fly 6 (39)", size: null, priceChf: 150.8, orderedAt: "2026-12-24T10:55:18Z", deadline: "2027-01-13T23:00:00Z", at: "2026-12-24T11:22:41Z", answeredAt: null, ...o });
const book = (...c: ShelfCheck[]): ShelfChecks => Object.fromEntries(c.map((x) => [x.lineId, x]));

describe("checksToTell", () => {
  it("a check nobody was told about rings, old records included; not at night", () => {
    expect(checksToTell(book(check()), NOW)).toHaveLength(1);
    expect(checksToTell(book(check()), Date.parse("2026-12-29T00:10:00Z"))).toHaveLength(0);
  });
  it("told today: silence; told a day ago without answer: again; answered: never", () => {
    expect(checksToTell(book(check({ notifiedAt: "2026-12-29T07:00:00Z" })), NOW)).toHaveLength(0);
    expect(checksToTell(book(check({ notifiedAt: "2026-12-28T07:00:00Z" })), NOW)).toHaveLength(1);
    expect(checksToTell(book(check({ status: "no" })), NOW)).toHaveLength(0);
  });
  it("a new pair brings the ones still waiting along, in one message", () => {
    expect(checksToTell(book(check({ notifiedAt: "2026-12-29T07:00:00Z" }), check({ lineId: "l2" })), NOW)).toHaveLength(2);
  });
});

describe("waiting time", () => {
  it("two days to answer from the message, never past 10 days before the delivery date", () => {
    expect(pendingWaitUntil(check(), NOW)?.toISOString()).toBe("2026-12-31T10:55:18.000Z");
    expect(pendingWaitUntil(check({ notifiedAt: "2026-12-29T07:10:00Z" }), NOW)?.toISOString()).toBe("2026-12-31T07:10:00.000Z");
    expect(pendingWaitUntil(check({ notifiedAt: "2026-12-29T07:10:00Z", deadline: "2027-01-09T07:10:00Z" }), NOW)?.toISOString()).toBe("2026-12-30T07:10:00.000Z");
  });
  it("a shop order keeps its fixed three days", () => {
    expect(checkOpenUntil(check({ channel: "SHOPIFY", orderedAt: "2026-12-28T07:10:00Z", deadline: null }), NOW)?.toISOString()).toBe("2026-12-31T07:10:00.000Z");
    expect(checkOpenUntil(check({ channel: "SHOPIFY", orderedAt: "2026-12-24T07:10:00Z", deadline: null }), NOW)).toBeNull();
  });
});

describe("shelfMessage", () => {
  it("names each pair, how many are on the shelf and what happens without an answer", () => {
    const m = shelfMessage([check(), check({ lineId: "l2", channel: "SHOPIFY", orderRef: "#8400", title: "196975000000", priceChf: null, orderedAt: "2026-12-28T07:10:00Z", deadline: null })], new Map([["l1", { name: null, sizeEu: "39", level: "HIGH" }], ["l2", { name: "Nike Air Heights", sizeEu: "40", level: "LOW" }]]), NOW, "https://x");
    expect(m.title).toBe("2 paires vendues sont à Aubonne");
    expect(m.message).toContain("• Nike Zoom Fly 6 (39) · Galaxus 218810280 · vendue 151 CHF · beaucoup en rayon");
    expect(m.message).toContain("• Nike Air Heights 40 · boutique #8400 · peut-être la dernière");
    expect(m.message).toMatch(/achat sur StockX dès le 31.12/);
    expect(m.click).toBe("https://x/ops/a-traiter");
  });
});
