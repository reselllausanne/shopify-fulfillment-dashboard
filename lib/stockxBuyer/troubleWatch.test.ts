import { describe, expect, it, vi } from "vitest";
import { runTroubleWatch, troubleLine, troubleMessage, troublesOf, type TroubleState, type TroubleUnit } from "./troubleWatch";

const NOW = Date.parse("2026-12-29T10:00:00Z");
const unit = (o: Partial<TroubleUnit> & { id: string }, code = "margin_abort", sell: number | null = 126, buy: number | null = 218): TroubleUnit => ({
  channel: "GALAXUS_DIRECT", orderRef: "212684771", lineRef: `line-${o.id}`, productName: "New Balance BBW550 (37)", sizeLabel: null, express: false,
  orderedAt: "2026-12-29T07:00:00Z", oversold: false, issue: { kind: "TO_BUY" }, task: { code, reason: "Trop cher", sellChf: sell, bestBuyChf: buy }, ...o,
} as TroubleUnit);

describe("troublesOf", () => {
  it("rings a sale under the purchase price, a missing seller and a pair nobody ordered for a day", () => {
    const list = troublesOf(
      [
        unit({ id: "a" }),
        unit({ id: "b" }, "oos_no_ask"),
        unit({ id: "c", orderedAt: "2026-12-27T07:00:00Z" }, "never_tried"),
        unit({ id: "d" }, "never_tried"),
      ],
      NOW
    );
    expect(list.map((t) => t.key)).toEqual(["a:TOO_EXPENSIVE", "b:NO_SELLER", "c:FORGOTTEN"]);
  });

  it("leaves out lots, our own stock, supplier articles, bought pairs, brand new orders and Aubonne lines", () => {
    const lot = [1, 2, 3, 4].map((i) => unit({ id: `l${i}`, lineRef: "lot" }));
    const list = troublesOf(
      [...lot, unit({ id: "s", oversold: true }), unit({ id: "alo" }, "alo_bag_or_quarter_zip"), unit({ id: "late", issue: { kind: "LATE" } }), unit({ id: "new", orderedAt: "2026-12-29T09:30:00Z" }), unit({ id: "aub" })],
      NOW,
      new Set(["line-aub"])
    );
    expect(list).toEqual([]);
  });
});

describe("troubleMessage", () => {
  it("says both prices and that the first purchase was cancelled", () => {
    const [t] = troublesOf([unit({ id: "a", channel: "SHOPIFY", orderRef: "#8234", productName: "adidas Megaride", sizeLabel: "43 1/3", issue: { kind: "SUPPLIER_CANCELLED" } }, "rebuy_too_expensive", 158, 211)], NOW);
    expect(troubleLine(t!)).toBe("#8234 adidas Megaride 43 1/3 : trop chère (vendue 158, StockX 211), le premier achat a été annulé");
    expect(troubleMessage([t!]).title).toBe("Vente à décider : #8234");
  });
});

describe("runTroubleWatch", () => {
  const run = async (state: TroubleState | null, units: TroubleUnit[], ok = true) => {
    const write = vi.fn(async (_s: TroubleState) => undefined);
    const notify = vi.fn(async () => ok);
    const r = await runTroubleWatch({ units: async () => units, quiet: async () => new Set(), read: async () => state, write, notify }, NOW);
    return { r, write, notify };
  };

  it("first pass records without ringing; then only the new ones ring, once", async () => {
    const first = await run(null, [unit({ id: "a" })]);
    expect(first.notify).not.toHaveBeenCalled();
    const saved = first.write.mock.calls[0]![0];
    const second = await run(saved, [unit({ id: "a" }), unit({ id: "b" })]);
    expect(second.notify).toHaveBeenCalledTimes(1);
    expect(second.r.told).toBe(1);
    const third = await run(second.write.mock.calls[0]![0], [unit({ id: "a" }), unit({ id: "b" })]);
    expect(third.notify).not.toHaveBeenCalled();
  });

  it("a message that did not leave is not recorded: it is tried again", async () => {
    const r = await run({ at: "", told: {} }, [unit({ id: "a" })], false);
    expect(r.notify).toHaveBeenCalledTimes(1);
    expect(r.write).not.toHaveBeenCalled();
  });
});
