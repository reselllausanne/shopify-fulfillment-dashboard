import { describe, expect, it } from "vitest";
import { offeredExchange, summarize, weeklyDue, weeklyMessage } from "./weekly";

describe("what the SAV decided in the week", () => {
  const rows = [
    { mode: "CANCEL_ORDER", amount: 442, status: "DONE" },
    { mode: "GESTURE", amount: 20, status: "DONE" },
    { mode: "GESTURE", amount: 20, status: "DONE" },
    { mode: "RETURN_CREDIT_BONUS", amount: 10, status: "FAILED" },
  ];
  it("adds up what was done, and counts apart what did not go through", () => {
    expect(summarize(rows)).toEqual({
      count: 3,
      refunded: 482,
      failed: 1,
      byMode: [
        { mode: "CANCEL_ORDER", label: "Commande annulée", count: 1, amount: 442 },
        { mode: "GESTURE", label: "Geste commercial", count: 2, amount: 40 },
      ],
    });
  });
  it("says the week in one push, and nothing for an empty week", () => {
    expect(weeklyMessage(summarize(rows))).toEqual({ title: "SAV, 7 derniers jours : 482 CHF rendus ou offerts", message: "1 × commande annulée (442 CHF), 2 × geste commercial (40 CHF)\n1 action pas aboutie." });
    expect(weeklyMessage(summarize([]))).toBeNull();
  });
  it("leaves on Monday morning, Zurich time", () => {
    expect(weeklyDue(new Date("2026-12-28T07:30:00Z"))).toBe("2026-12-28");
    expect(weeklyDue(new Date("2026-12-28T06:30:00Z"))).toBeNull();
    expect(weeklyDue(new Date("2026-12-29T07:30:00Z"))).toBeNull();
  });
  it("shows the price differences she chose to offer, not the ones the rule offers, nor Théo's", () => {
    const since = new Date("2026-12-20T00:00:00Z");
    const row = (ex: object) => ({ id: "f1", externalOrderId: "#7901", productTitle: "Nike Shox TL", currency: "CHF", rawJson: { customerExchange: { offerChosen: true, by: "SAV", at: "2026-12-26T10:00:00Z", priceOffered: 68.6, state: "waiting_return", ...ex } } });
    expect(offeredExchange(row({}), since)).toMatchObject({ orderName: "#7901", mode: "EXCHANGE_OFFER", label: "Différence d'échange offerte", amount: 68.6, status: "DONE" });
    // The real cost is known: what we lose, not the difference on the site. Nothing lost: not in the list.
    expect(offeredExchange(row({ priceOffered: 282.6, realExtra: 29.53, priceDifferenceDue: 0 }), since)?.amount).toBe(29.53);
    expect(offeredExchange(row({ priceOffered: 46.6, realExtra: -20.3 }), since)).toBeNull();
    for (const ex of [{ offerChosen: undefined }, { by: "Admin" }, { state: "cancelled" }, { at: "2026-12-10T10:00:00Z" }, { priceOffered: 0 }]) expect(offeredExchange(row(ex), since)).toBeNull();
  });
});
