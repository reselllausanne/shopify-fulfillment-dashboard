import { describe, expect, it, vi } from "vitest";
import { lotsOf, morningList, priceSeen, runTroubleWatch, troubleLine, troubleMessage, troublesOf, type TroubleState, type TroubleUnit, withOwnWord } from "./troubleWatch";

const NOW = Date.parse("2026-12-29T10:00:00Z");
const unit = (o: Partial<TroubleUnit> & { id: string }, code = "margin_abort", sell: number | null = 126, buy: number | null = 218): TroubleUnit => ({
  channel: "GALAXUS_WAREHOUSE", orderRef: "212684771", lineRef: `line-${o.id}`, productName: "New Balance BBW550 (37)", sizeLabel: null, express: false,
  orderedAt: "2026-12-29T07:00:00Z", oversold: false, issue: { kind: "TO_BUY" }, task: { code, reason: "Trop cher", sellChf: sell, bestBuyChf: buy }, ...o,
} as TroubleUnit);
/** A purchase the seller cancelled: the buyer only says « rebuy pending », its refusal is in the history. */
const cancelled = (o: Partial<TroubleUnit> & { id: string }, history: Array<{ at: string; code: string; detail?: string }> = []) =>
  unit({ issue: { kind: "SUPPLIER_CANCELLED" }, supplier: { cancelledAt: "2026-12-29T05:00:00Z" }, ...o, task: { code: "rebuy_pending", reason: "", sellChf: 231.56, bestBuyChf: null, history: history.map((h) => ({ detail: null, cheapestChf: null, ...h })) } });

describe("troublesOf", () => {
  it("keeps a sale under the purchase price, a missing seller and a pair nobody ordered for a day", () => {
    const list = troublesOf([unit({ id: "a" }), unit({ id: "b" }, "oos_no_ask"), unit({ id: "c", orderedAt: "2026-12-27T07:00:00Z" }, "never_tried"), unit({ id: "d" }, "never_tried")], NOW);
    expect(list.map((t) => t.key)).toEqual(["a:TOO_EXPENSIVE", "b:NO_SELLER", "c:FORGOTTEN"]);
  });

  it("leaves out lots, our own stock, supplier articles, bought pairs, brand new orders, Aubonne lines and pairs on their way on GOAT", () => {
    const lot = [1, 2, 3, 4].map((i) => unit({ id: `l${i}`, lineRef: "lot" }));
    const list = troublesOf(
      [...lot, unit({ id: "s", oversold: true }), unit({ id: "alo" }, "alo_bag_or_quarter_zip"), unit({ id: "him" }, "gta_controller_user_2026-12-28"), unit({ id: "late", issue: { kind: "LATE" } }), unit({ id: "new", orderedAt: "2026-12-29T09:30:00Z" }), unit({ id: "aub" }), unit({ id: "pay" })],
      NOW,
      new Set(["line-aub"]),
      [{ unitId: "pay", status: "waiting" }]
    );
    expect(list).toEqual([]);
  });

  it("says why a cancelled purchase was not bought again (the message of 30.12, 08:11)", () => {
    const list = troublesOf(
      [
        cancelled({ id: "fleece" }, [{ at: "2026-12-29T06:13:00Z", code: "margin", detail: "sell 231.56 vs total 267.25 margin -15.4% (floor -15%)" }, { at: "2026-12-08T12:46:00Z", code: "bought" }]),
        cancelled({ id: "toque", productName: "Arc'teryx Bird Head Toque (One size)" }, [{ at: "2026-12-22T20:40:00Z", code: "manual_hold" }]),
        cancelled({ id: "wait", supplier: { cancelledAt: "2026-12-29T09:00:00Z" }, orderedAt: "2026-12-01T09:00:00Z" }),
      ],
      NOW
    );
    expect(list.map((t) => [t.unit.id, t.kind, t.buyChf, t.why])).toEqual([["fleece", "TOO_EXPENSIVE", 267.25, ""], ["toque", "BY_HAND", null, "ta règle : bonnet"]]);
  });

  it("says in words what a person has to do, within hours for an express order", () => {
    const list = troublesOf([unit({ id: "slug" }, "slug_unresolved"), unit({ id: "abroad" }, "abroad_by_hand"), unit({ id: "stuck" }, "max_attempts:price_moved"), unit({ id: "exp", express: true, orderedAt: "2026-12-29T05:00:00Z" }, "never_tried")], NOW);
    expect(Object.fromEntries(list.map((t) => [t.unit.id, t.why]))).toEqual({ slug: "modèle introuvable sur StockX", abroad: "livraison à l'étranger", stuck: "l'acheteur a échoué plusieurs fois", exp: "l'acheteur ne l'a jamais essayée" });
  });
});

describe("the words", () => {
  it("reads StockX's price in the buyer's three ways of writing it", () => {
    const p = (detail: string) => priceSeen({ detail, cheapestChf: null });
    expect([p("sell 231.56 vs total 267.25 margin"), p("live quote: cheapest STANDARD 269.40 vs sell 221.91"), p("sell=165.95 exp=297.35 (-79.2%) std=222.1 (-33.8%)"), p("no ask")]).toEqual([267.25, 269.4, 222.1, null]);
  });

  it("gives both prices, GOAT's, and the size of a long name", () => {
    const [t] = troublesOf([unit({ id: "a", channel: "SHOPIFY", orderRef: "#8234", productName: "adidas Megaride", sizeLabel: "43 1/3", issue: { kind: "SUPPLIER_CANCELLED" } }, "rebuy_too_expensive", 158, 211)], NOW, new Set(), [{ unitId: "a", status: "refused", reason: "à perte : 235 CHF tout compris pour une vente à 158 CHF" }]);
    expect(troubleLine(t!)).toBe("• #8234 adidas Megaride 43 1/3 : vendue 158, coûte 211, GOAT 235, 1er achat annulé");
    const [long] = troublesOf([unit({ id: "b", productName: "Nike Air Max Plus Light Smoke Grey Blue Lightning Racer Blue Black (GS) (36.5)" })], NOW);
    expect(troubleLine(long!)).toContain("Nike Air Max Plus Light Smoke Grey Blue Ligh 36.5 :");
  });

  it("groups by reason, pairs of one line together", () => {
    const m = troubleMessage(troublesOf([unit({ id: "a" }), unit({ id: "u1", lineRef: "u", productName: "Ugg Lowmel (38)" }, "never_tried"), unit({ id: "u2", lineRef: "u", productName: "Ugg Lowmel (38)" }, "never_tried")], NOW));
    expect(m.title).toBe("2 ventes à décider");
    expect(m.message).toContain("TROP CHÈRES (1) : accepter la perte ou rembourser\n• 212684771 New Balance BBW550 37 : vendue 126, coûte 218");
    expect(m.message).toContain("• 212684771 2 × Ugg Lowmel 38 : ta règle : UGG de notre stock");
  });

  it("only counts the orders of more than 45 days in the morning list", () => {
    const m = morningList(troublesOf([unit({ id: "a" }), unit({ id: "old", orderRef: "#7505", orderedAt: "2026-10-15T07:00:00Z" })], NOW), { count: 30, chf: 4639 })!;
    expect(m.title).toBe("Achats : 1 vente attend ta décision");
    expect(m.message).not.toContain("#7505");
    expect(m.message).toContain("Et 1 ancienne de plus de 45 jours");
    expect(m.message).toContain("Achetées depuis hier : 30 (4639 CHF).");
    expect(morningList([], { count: 0, chf: 0 })).toBeNull();
  });
});

describe("withOwnWord", () => {
  it("never says « jamais essayée » of a pair he chose to buy himself (212288068)", () => {
    const u = unit({ id: "a", unitIndex: 0, orderedAt: "2026-12-20T07:00:00Z" }, "never_tried");
    const [t] = troublesOf(withOwnWord([u], { "line-a:0": { reason: "user_manual" } }), NOW);
    expect([t!.kind, t!.why]).toEqual(["BY_HAND", "tu as choisi de l'acheter toi-même"]);
    expect(withOwnWord([u], {})[0]).toBe(u);
  });
});

describe("lotsOf", () => {
  it("counts what is left to buy of the lots the list leaves out, never a small line", () => {
    const lot = [1, 2, 3, 4].map((i) => unit({ id: `l${i}`, lineRef: "lot", ...(i === 1 ? { issue: { kind: "LATE" as const } } : {}) }));
    const lots = lotsOf([...lot, unit({ id: "a" })]);
    expect(lots).toEqual({ lines: 1, pieces: 3 });
    expect(morningList([], { count: 0, chf: 0 }, lots)!.message).toContain("Lots de 4 pièces et plus, à acheter par toi : 1 (3 pièces)");
  });
});

describe("runTroubleWatch", () => {
  const run = async (state: TroubleState | null, units: TroubleUnit[], ok = true, now = NOW) => {
    const write = vi.fn(async (_s: TroubleState) => undefined);
    const notify = vi.fn(async (_m: { title: string }) => ok);
    const r = await runTroubleWatch({ units: async () => units, quiet: async () => new Set(), claims: async () => [], bought: async () => ({ count: 2, chf: 300 }), read: async () => state, write, notify }, now);
    return { r, write, notify, saved: write.mock.calls[0]?.[0] };
  };

  it("first pass records without ringing; a new pair rings once the same day; the whole list comes back every morning", async () => {
    const first = await run(null, [unit({ id: "a" })]);
    expect(first.notify).not.toHaveBeenCalled();
    const list = await run(first.saved!, [unit({ id: "a" })]);
    expect(list.notify.mock.calls[0]![0].title).toBe("Achats : 1 vente attend ta décision");
    const quiet = await run(list.saved!, [unit({ id: "a" })]);
    expect(quiet.notify).not.toHaveBeenCalled();
    const fresh = await run(list.saved!, [unit({ id: "a" }), unit({ id: "b" })]);
    expect(fresh.notify.mock.calls[0]![0].title).toBe("À décider : 212684771");
    const nextDay = await run(fresh.saved!, [unit({ id: "a" }), unit({ id: "b" })], true, NOW + 24 * 3_600_000);
    expect(nextDay.notify.mock.calls[0]![0].title).toBe("Achats : 2 ventes attendent ta décision");
  });

  it("a message that did not leave is not recorded: it is tried again", async () => {
    const r = await run({ at: "", told: {} }, [unit({ id: "a" })], false);
    expect(r.notify).toHaveBeenCalledTimes(1);
    expect(r.write).not.toHaveBeenCalled();
  });
});
