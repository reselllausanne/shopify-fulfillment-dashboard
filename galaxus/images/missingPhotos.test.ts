import { describe, expect, it } from "vitest";
import { dueProducts, usablePhotos } from "./missingPhotos";

const now = new Date("2026-12-28T18:00:00Z");
const size = (sizes: Record<string, number>) => async (u: string) => ({ ok: sizes[u] >= 500, longEdge: sizes[u] ?? null });

describe("dueProducts", () => {
  it("skips products without a style code and those GOAT did not have in the last 30 days", () => {
    const products = [{ id: "a", styleId: "FX4016" }, { id: "b", styleId: " " }, { id: "c", styleId: "X" }, { id: "d", styleId: "Y" }];
    const notFound = { c: "2026-12-20T00:00:00Z", d: "2026-11-01T00:00:00Z" };
    expect(dueProducts(products, notFound, now).map((p) => p.id)).toEqual(["a", "d"]);
  });
});

describe("usablePhotos", () => {
  it("keeps real photos, once each", async () => {
    expect(await usablePhotos(["a", "b", "a"], size({ a: 1000, b: 1000 }))).toEqual(["a", "b"]);
  });
  it("refuses the product when the first picture is GOAT's empty one (90 px)", async () => {
    expect(await usablePhotos(["a", "b"], size({ a: 90, b: 1000 }))).toEqual([]);
  });
  it("drops a later picture that is too small or cannot be read", async () => {
    const probe = async (u: string) => {
      if (u === "c") throw new Error("404");
      return size({ a: 1000, b: 90, d: 800 })(u);
    };
    expect(await usablePhotos(["a", "b", "c", "d"], probe)).toEqual(["a", "d"]);
  });
});
