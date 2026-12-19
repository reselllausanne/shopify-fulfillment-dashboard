import { describe, expect, it, vi } from "vitest";
import type { UnbuyableConfig } from "./decide";
import { runPass, type Candidate, type LoadedCandidate, type PassDeps } from "./scan";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

const NOW = new Date("2026-12-26T10:00:00Z");
const live: UnbuyableConfig = { mode: "live", afterDays: 7, maxPerPass: 2, verdictMaxAgeHours: 72 };

const cand = (n: number, cancelledDaysAgo = 9): Candidate => ({
  unitId: `unit-${n}`,
  orderName: `#80${n}`,
  lineRef: `gid://shopify/LineItem/${n}`,
  productName: "Nike Cortez",
  sizeLabel: "41",
  supplierRef: `03-X${n}`,
  supplyCancelledAt: new Date(NOW.getTime() - cancelledDaysAgo * 86_400_000),
  matchId: `match-${n}`,
});

const due = (n: number, over: Partial<LoadedCandidate["facts"]> = {}, cancelledDaysAgo = 9): LoadedCandidate => ({
  candidate: cand(n, cancelledDaysAgo),
  facts: {
    channel: "SHOPIFY",
    unitState: "ORDERED",
    pairsOnLine: 1,
    orderOpen: true,
    personOnIt: false,
    handledAt: null,
    verdict: { status: "no_sellers", reason: "rebuy_sold_out", decidedAt: new Date(NOW.getTime() - 3_600_000) },
    cancelMailSentAt: new Date(NOW.getTime() - 8 * 86_400_000),
    ...over,
  },
});

const deps = (loaded: LoadedCandidate[], over: Partial<PassDeps> = {}): PassDeps & { refund: ReturnType<typeof vi.fn>; mail: ReturnType<typeof vi.fn> } => ({
  load: async () => loaded,
  refund: vi.fn(async () => ({ amount: 238, currency: "CHF", mode: "CANCEL_LINE", repeated: false })),
  mail: vi.fn(async () => ({ sent: true })),
  ...over,
}) as never;

describe("runPass", () => {
  it("does nothing when off", async () => {
    const d = deps([due(1)]);
    const r = await runPass(d, { ...live, mode: "off" }, NOW);
    expect(r.considered).toBe(0);
    expect(d.refund).not.toHaveBeenCalled();
  });

  it("dry run reports what it would refund and touches nothing", async () => {
    const d = deps([due(1), due(2, { personOnIt: true })]);
    const r = await runPass(d, { ...live, mode: "dry" }, NOW);
    expect(r.wouldRefund.map((l) => l.order)).toEqual(["#801"]);
    expect(r.people.map((l) => l.order)).toEqual(["#802"]);
    expect(d.refund).not.toHaveBeenCalled();
    expect(d.mail).not.toHaveBeenCalled();
  });

  it("live: refunds the line with a stable key, then writes to the customer once", async () => {
    const d = deps([due(1)]);
    const r = await runPass(d, live, NOW);
    expect(d.refund).toHaveBeenCalledTimes(1);
    expect(d.refund.mock.calls[0][0].unitId).toBe("unit-1");
    expect(d.refund.mock.calls[0][1]).toContain("Remboursement automatique");
    expect(d.mail).toHaveBeenCalledWith(expect.objectContaining({ unitId: "unit-1" }), { amount: 238, currency: "CHF", orderContinues: true });
    expect(r.refunded).toHaveLength(1);
    expect(r.refunded[0].text).toContain("238.00 CHF");
    expect(r.refunded[0].text).toContain("client prévenu par mail");
  });

  it("says the whole order goes when the last line was refunded", async () => {
    const d = deps([due(1)], { refund: vi.fn(async () => ({ amount: 526, currency: "CHF", mode: "CANCEL_ORDER", repeated: false })) });
    await runPass(d, live, NOW);
    expect(d.mail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orderContinues: false }));
  });

  it("caps the refunds of one pass, oldest cancellation first", async () => {
    const d = deps([due(3, {}, 9), due(1, {}, 20), due(2, {}, 15)]);
    const r = await runPass(d, live, NOW);
    expect(d.refund.mock.calls.map((c) => c[0].unitId)).toEqual(["unit-1", "unit-2"]);
    expect(r.refunded).toHaveLength(2);
    expect(r.waiting.map((l) => l.order)).toEqual(["#803"]);
  });

  it("a refusal goes to the errors, the other orders go on, a failed mail does not undo the refund", async () => {
    const refund = vi
      .fn()
      .mockRejectedValueOnce(new Error("La boutique a refusé"))
      .mockResolvedValueOnce({ amount: 100, currency: "CHF", mode: "CANCEL_LINE", repeated: false });
    const mail = vi.fn().mockRejectedValue(new Error("postmark down"));
    const r = await runPass({ load: async () => [due(1, {}, 20), due(2, {}, 15)], refund, mail } as never, live, NOW);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].text).toContain("La boutique a refusé");
    expect(r.refunded).toHaveLength(1);
    expect(r.refunded[0].text).toContain("mail en échec");
  });
});
