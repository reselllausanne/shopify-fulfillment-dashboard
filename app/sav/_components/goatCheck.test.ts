import { afterEach, describe, expect, it, vi } from "vitest";
import { checkGoat } from "./goatCheck";

const stockx = { source: "StockX" as const, chf: 348.63, stockxChf: 348.63, goatChf: null, url: null };
const goat = { source: "GOAT" as const, chf: 206.97, stockxChf: 348.63, goatChf: 206.97, url: "https://goat" };
const answers = (...list: Array<object | Error>) => {
  const f = vi.fn(async () => {
    const a = list.length > 1 ? list.shift()! : list[0];
    if (a instanceof Error) throw a;
    return { ok: true, json: async () => a };
  });
  vi.stubGlobal("fetch", f);
  return f;
};
afterEach(() => vi.unstubAllGlobals());

describe("checkGoat", () => {
  it("one answer is enough", async () => {
    const f = answers({ ok: true, cost: goat, goatDown: false });
    expect(await checkGoat("v", 176.4, stockx, 0)).toEqual({ cost: goat, unsure: false });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("silent, then there", async () => {
    answers(new Error("network"), { ok: true, cost: stockx, goatDown: true }, { ok: true, cost: goat, goatDown: false });
    expect(await checkGoat("v", 176.4, stockx, 0)).toEqual({ cost: goat, unsure: false });
  });
  it("silent three times: the StockX cost, said not sure", async () => {
    const f = answers({ ok: true, cost: null, goatDown: true });
    expect(await checkGoat("v", 176.4, stockx, 0)).toEqual({ cost: stockx, unsure: true });
    expect(f).toHaveBeenCalledTimes(3);
  });
});
