import { describe, expect, it } from "vitest";
import { summarize, weeklyDue, weeklyMessage } from "./weekly";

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
    expect(weeklyMessage(summarize(rows))).toEqual({ title: "SAV, 7 derniers jours : 482 CHF rendus", message: "1 × commande annulée (442 CHF), 2 × geste commercial (40 CHF)\n1 action pas aboutie." });
    expect(weeklyMessage(summarize([]))).toBeNull();
  });
  it("leaves on Monday morning, Zurich time", () => {
    expect(weeklyDue(new Date("2026-12-28T07:30:00Z"))).toBe("2026-12-28");
    expect(weeklyDue(new Date("2026-12-28T06:30:00Z"))).toBeNull();
    expect(weeklyDue(new Date("2026-12-29T07:30:00Z"))).toBeNull();
  });
});
