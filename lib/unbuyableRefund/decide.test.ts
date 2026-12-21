import { describe, expect, it } from "vitest";
import { autoRefundDue, configFromEnv, decideUnbuyable, zurichDay, type UnbuyableFacts } from "./decide";

const cfg = { afterDays: 5 };
const NOW = new Date("2026-12-26T10:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

const facts = (over: Partial<UnbuyableFacts> = {}): UnbuyableFacts => ({
  now: NOW,
  channel: "SHOPIFY",
  unitState: "ORDERED",
  orderOpen: true,
  pairsOnLine: 1,
  linked: false,
  buyInProgress: false,
  questionOnPair: false,
  cancelMailSentAt: ago(6),
  canMail: true,
  ...over,
});

describe("decideUnbuyable", () => {
  it("refunds a pair nothing is linked to, 5 days after the customer was told", () => {
    expect(decideUnbuyable(facts(), cfg).act).toBe("REFUND");
    expect(decideUnbuyable(facts({ cancelMailSentAt: ago(5.01) }), cfg).act).toBe("REFUND");
  });

  it("waits during the 5 days and says until when", () => {
    const d = decideUnbuyable(facts({ cancelMailSentAt: ago(2) }), cfg);
    expect(d.act).toBe("WAIT");
    expect(d.act === "WAIT" && d.dueAt?.toISOString()).toBe("2026-12-29T10:00:00.000Z");
  });

  it("tells the customer first when the 'looking for another seller' mail never left, and only then waits", () => {
    const d = decideUnbuyable(facts({ cancelMailSentAt: null }), cfg);
    expect(d).toMatchObject({ act: "MAIL_FIRST" });
    expect(d.act === "MAIL_FIRST" && d.dueAt.toISOString()).toBe("2026-12-31T10:00:00.000Z");
    expect(decideUnbuyable(facts({ cancelMailSentAt: null, canMail: false }), cfg).act).toBe("PERSON");
  });

  it("does nothing once a purchase is linked again (rebuy, GOAT, manual link)", () => {
    expect(decideUnbuyable(facts({ linked: true }), cfg).act).toBe("SKIP");
  });

  it("never refunds under a checkout in progress, nor while a question to Théo is open on the pair", () => {
    expect(decideUnbuyable(facts({ buyInProgress: true }), cfg).act).toBe("WAIT");
    expect(decideUnbuyable(facts({ questionOnPair: true }), cfg).act).toBe("WAIT");
  });

  it("after a deploy, lets the buyer look once with its new rules (up to a day) before refunding", () => {
    const since = new Date(NOW.getTime() - 2 * 3_600_000);
    expect(decideUnbuyable(facts({ since, buyerLookedAt: ago(1) }), cfg).act).toBe("WAIT");
    expect(decideUnbuyable(facts({ since, buyerLookedAt: new Date(since.getTime() + 60_000) }), cfg).act).toBe("REFUND");
    expect(decideUnbuyable(facts({ since, buyerLookedAt: null }), cfg).act).toBe("REFUND");
    expect(decideUnbuyable(facts({ since: ago(1.5), buyerLookedAt: ago(3) }), cfg).act).toBe("REFUND");
  });

  it("leaves a line of several pairs to a person: the refund would take the whole line", () => {
    expect(decideUnbuyable(facts({ pairsOnLine: 2 }), cfg).act).toBe("PERSON");
  });

  it("skips what is not its business", () => {
    expect(decideUnbuyable(facts({ channel: "GALAXUS_DIRECT" }), cfg).act).toBe("SKIP");
    expect(decideUnbuyable(facts({ unitState: "BOUGHT" }), cfg).act).toBe("SKIP");
    expect(decideUnbuyable(facts({ orderOpen: false }), cfg).act).toBe("SKIP");
  });
});

describe("configFromEnv", () => {
  it("is on by default; off or dry only when written", () => {
    expect(configFromEnv({}).mode).toBe("live");
    expect(configFromEnv({ UNBUYABLE_REFUND: "off" }).mode).toBe("off");
    expect(configFromEnv({ UNBUYABLE_REFUND: "0" }).mode).toBe("off");
    expect(configFromEnv({ UNBUYABLE_REFUND: " DRY " }).mode).toBe("dry");
  });

  it("waits 5 days by default and clamps bad numbers", () => {
    expect(configFromEnv({})).toMatchObject({ afterDays: 5, maxPerPass: 5 });
    expect(configFromEnv({ UNBUYABLE_REFUND_AFTER_DAYS: "abc", UNBUYABLE_REFUND_MAX: "-3" })).toMatchObject({ afterDays: 5, maxPerPass: 1 });
    expect(autoRefundDue(new Date("2026-12-18T03:18:00Z"), 5).toISOString()).toBe("2026-12-23T03:18:00.000Z");
  });
});

describe("found elsewhere", () => {
  it("goes to a person instead of the refund", () => {
    const d = decideUnbuyable(
      { now: new Date("2026-12-26T10:00:00Z"), channel: "SHOPIFY", unitState: "ORDERED", orderOpen: true, pairsOnLine: 1, linked: false, buyInProgress: false, questionOnPair: false, cancelMailSentAt: new Date("2026-12-10T10:00:00Z"), canMail: true, foundElsewhere: { seller: "SporTipTop", priceChf: 192.8, shipChf: 20, where: "CH" } },
      { afterDays: 5 }
    );
    expect(d).toEqual({ act: "PERSON", reason: expect.stringContaining("Trouvée ailleurs : SporTipTop, ≈ 193 CHF + port 20 CHF, livre en Suisse") });
  });
});

describe("automatic refund only for orders from its start day on", () => {
  const since = zurichDay("2026-12-21");
  it("reads the start day as midnight in Zurich, and ignores anything else", () => {
    expect(since?.toISOString()).toBe("2026-12-20T23:00:00.000Z");
    expect(zurichDay("21.12.2026")).toBeNull();
    expect(zurichDay(undefined)).toBeNull();
  });
  it("refunds a due pair ordered on or after the start day", () => {
    expect(decideUnbuyable(facts({ orderedAt: new Date("2026-12-21T08:00:00Z") }), { afterDays: 7, ordersSince: since }).act).toBe("WAIT");
    const late = facts({ now: new Date("2027-01-05T10:00:00Z"), cancelMailSentAt: new Date("2026-12-22T10:00:00Z"), orderedAt: new Date("2026-12-21T08:00:00Z") });
    expect(decideUnbuyable(late, { afterDays: 7, ordersSince: since }).act).toBe("REFUND");
  });
  it("hands an older order to a person instead of refunding it", () => {
    const d = decideUnbuyable(facts({ orderedAt: new Date("2026-12-15T08:00:00Z") }), { afterDays: 5, ordersSince: since });
    expect(d.act).toBe("PERSON");
    expect(decideUnbuyable(facts({ orderedAt: null }), { afterDays: 5, ordersSince: since }).act).toBe("PERSON");
  });
  it("keeps refunding every order when no start day is set", () => {
    expect(decideUnbuyable(facts({ orderedAt: new Date("2026-12-15T08:00:00Z") }), { afterDays: 5, ordersSince: null }).act).toBe("REFUND");
  });
  it("reads the start day from UNBUYABLE_REFUND_ORDERS_SINCE", () => {
    expect(configFromEnv({ UNBUYABLE_REFUND_ORDERS_SINCE: "2026-12-21" } as NodeJS.ProcessEnv).ordersSince?.toISOString()).toBe("2026-12-20T23:00:00.000Z");
    expect(configFromEnv({} as NodeJS.ProcessEnv).ordersSince).toBeNull();
  });
});

