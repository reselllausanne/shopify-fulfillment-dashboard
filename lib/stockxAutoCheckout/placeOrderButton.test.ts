import { describe, expect, it, vi } from "vitest";
import { clickPlaceOrder } from "@/lib/stockxCheckout";

/** A review page whose pay button reads these labels, one per reading (the last one stays). */
function page(labels: string[]) {
  const click = vi.fn(async () => {});
  let i = 0;
  const btn = { innerText: async () => labels[Math.min(i++, labels.length - 1)], isVisible: async () => true, scrollIntoViewIfNeeded: async () => {}, click };
  const p = { getByRole: () => ({ count: async () => 1, nth: () => btn }), waitForTimeout: async () => {}, evaluate: vi.fn(async () => "x") };
  return { p: p as never, click, evaluate: p.evaluate };
}

describe("the pay button", () => {
  it("is clicked once it is ready, not while it loads", async () => {
    const f = page(["Loading... Passer commande", "Loading... Passer commande", "Passer commande"]);
    expect(await clickPlaceOrder(f.p)).toBe(true);
    expect(f.click).toHaveBeenCalledTimes(1);
  });

  it("still loading: no click at all, by any way", async () => {
    const f = page(["Loading... Passer commande"]);
    expect(await clickPlaceOrder(f.p, { readyMs: 20 })).toBe(false);
    expect(f.click).not.toHaveBeenCalled();
    expect(f.evaluate).not.toHaveBeenCalled();
  });

  it("the review step is there only when the button is ready", async () => {
    expect(await clickPlaceOrder(page(["Loading... Passer commande"]).p, { dry: true })).toBe(false);
    expect(await clickPlaceOrder(page(["Passer commande"]).p, { dry: true })).toBe(true);
  });
});
