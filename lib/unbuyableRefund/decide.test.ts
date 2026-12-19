import { describe, expect, it } from "vitest";
import { configFromEnv, decideUnbuyable, type UnbuyableFacts } from "./decide";

const cfg = { afterDays: 7, verdictMaxAgeHours: 72 };
const NOW = new Date("2026-12-26T10:00:00Z");
const h = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

const facts = (over: Partial<UnbuyableFacts> = {}): UnbuyableFacts => ({
  now: NOW,
  channel: "SHOPIFY",
  unitState: "ORDERED",
  pairsOnLine: 1,
  orderOpen: true,
  personOnIt: false,
  handledAt: null,
  verdict: { status: "no_sellers", reason: "rebuy_sold_out", decidedAt: h(2) },
  cancelMailSentAt: h(24 * 8),
  ...over,
});

describe("decideUnbuyable", () => {
  it("refunds a pair nobody can buy once the wait since the mail is over", () => {
    expect(decideUnbuyable(facts(), cfg).act).toBe("REFUND");
  });

  it("waits until 7 days after the mail, not after the cancellation", () => {
    const d = decideUnbuyable(facts({ cancelMailSentAt: h(24 * 3) }), cfg);
    expect(d.act).toBe("WAIT");
    expect(d.act === "WAIT" && d.dueAt?.toISOString()).toBe("2026-12-30T10:00:00.000Z");
    expect(decideUnbuyable(facts({ cancelMailSentAt: h(24 * 7 - 1) }), cfg).act).toBe("WAIT");
    expect(decideUnbuyable(facts({ cancelMailSentAt: h(24 * 7 + 1) }), cfg).act).toBe("REFUND");
  });

  it("never refunds before the customer was told", () => {
    const d = decideUnbuyable(facts({ cancelMailSentAt: null }), cfg);
    expect(d.act).toBe("PERSON");
  });

  it("leaves a price decision to a person: a seller exists above the cap", () => {
    const d = decideUnbuyable(facts({ verdict: { status: "too_expensive", reason: "rebuy_too_expensive", decidedAt: h(1) } }), cfg);
    expect(d).toMatchObject({ act: "PERSON" });
  });

  it("leaves any other block to a person (missing size, no slug, window)", () => {
    const d = decideUnbuyable(facts({ verdict: { status: "needs_review", reason: "rebuy_no_sku_or_size", decidedAt: h(1) } }), cfg);
    expect(d).toMatchObject({ act: "PERSON" });
  });

  it("waits when the buyer has not looked yet, or its 'no seller' is too old (a seller may be back)", () => {
    expect(decideUnbuyable(facts({ verdict: null }), cfg).act).toBe("WAIT");
    expect(decideUnbuyable(facts({ verdict: { status: "no_sellers", reason: "rebuy_sold_out", decidedAt: h(73) } }), cfg).act).toBe("WAIT");
    expect(decideUnbuyable(facts({ verdict: { status: "no_sellers", reason: "rebuy_sold_out", decidedAt: h(71) } }), cfg).act).toBe("REFUND");
  });

  it("stands aside when a person is on the order", () => {
    expect(decideUnbuyable(facts({ personOnIt: true }), cfg).act).toBe("PERSON");
  });

  it("pauses 7 days after a person pressed « Client prévenu »", () => {
    expect(decideUnbuyable(facts({ handledAt: h(24 * 2) }), cfg).act).toBe("WAIT");
    expect(decideUnbuyable(facts({ handledAt: h(24 * 8) }), cfg).act).toBe("REFUND");
  });

  it("does not take a line of several pairs: the refund would take the whole line", () => {
    expect(decideUnbuyable(facts({ pairsOnLine: 2 }), cfg).act).toBe("PERSON");
  });

  it("skips what is not its business", () => {
    expect(decideUnbuyable(facts({ channel: "GALAXUS_DIRECT" }), cfg).act).toBe("SKIP");
    expect(decideUnbuyable(facts({ unitState: "BOUGHT" }), cfg).act).toBe("SKIP");
    expect(decideUnbuyable(facts({ orderOpen: false }), cfg).act).toBe("SKIP");
  });
});

describe("configFromEnv", () => {
  it("is off unless dry or live is written", () => {
    expect(configFromEnv({}).mode).toBe("off");
    expect(configFromEnv({ UNBUYABLE_REFUND: "1" }).mode).toBe("off");
    expect(configFromEnv({ UNBUYABLE_REFUND: "dry" }).mode).toBe("dry");
    expect(configFromEnv({ UNBUYABLE_REFUND: " LIVE " }).mode).toBe("live");
  });

  it("has safe defaults and clamps bad numbers", () => {
    expect(configFromEnv({})).toMatchObject({ afterDays: 7, maxPerPass: 5, verdictMaxAgeHours: 72 });
    expect(configFromEnv({ UNBUYABLE_REFUND_AFTER_DAYS: "abc", UNBUYABLE_REFUND_MAX: "-3" })).toMatchObject({ afterDays: 7, maxPerPass: 1 });
    expect(configFromEnv({ UNBUYABLE_REFUND_AFTER_DAYS: "0" }).afterDays).toBe(1);
  });
});
