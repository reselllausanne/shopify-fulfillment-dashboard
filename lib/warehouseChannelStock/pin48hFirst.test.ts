import { describe, expect, it } from "vitest";
import { pin48hCollections, pin48hFirst, pinMoves, type Pin48hShop } from "./pin48hFirst";

function apply(ordered: string[], moves: Array<{ id: string; newPosition: number }>): string[] {
  const list = [...ordered];
  for (const m of moves) {
    list.splice(list.indexOf(m.id), 1);
    list.splice(m.newPosition, 0, m.id);
  }
  return list;
}

describe("pinMoves", () => {
  it("puts shelf products first in their current order, rest unchanged", () => {
    const ordered = ["a", "b", "s1", "c", "s2", "d", "s3"];
    const shelf = new Set(["s1", "s2", "s3"]);
    expect(apply(ordered, pinMoves(ordered, shelf))).toEqual(["s1", "s2", "s3", "a", "b", "c", "d"]);
  });

  it("does nothing when the top is already right", () => {
    expect(pinMoves(["s1", "s2", "a", "b"], new Set(["s1", "s2"]))).toEqual([]);
  });

  it("only moves from the first wrong place; a product that left the shelf falls below the block", () => {
    const ordered = ["s1", "gone", "s2", "a", "s3"];
    const shelf = new Set(["s1", "s2", "s3"]);
    const moves = pinMoves(ordered, shelf);
    expect(moves.map((m) => m.id)).toEqual(["s2", "s3"]);
    expect(apply(ordered, moves)).toEqual(["s1", "s2", "s3", "gone", "a"]);
  });
});

function fakeShop(ordered: string[], sortOrder = "BEST_SELLING") {
  const calls: string[] = [];
  let list = [...ordered];
  const shop: Pin48hShop = {
    async collection(handle) {
      return handle === "express-delivery" ? { id: "C1", sortOrder } : null;
    },
    async orderedProductIds() {
      return list;
    },
    async setManualSort() {
      calls.push("manual");
    },
    async reorder(_id, moves) {
      calls.push(`reorder:${moves.length}`);
      list = apply(list, moves);
    },
  };
  return { shop, calls, list: () => list };
}

describe("pin48hFirst", () => {
  const q = (rows: Array<{ productId: string }>) => (async () => rows) as never;

  it("switches to manual once and moves shelf products to the top (live)", async () => {
    const f = fakeShop(["a", "s1", "b", "s2"]);
    const [r] = await pin48hFirst({ q: q([{ productId: "s1" }, { productId: "s2" }, { productId: "elsewhere" }]), shop: f.shop, live: true, handles: ["express-delivery"] });
    expect(r).toMatchObject({ shelf: 2, moves: 2, switchedToManual: true, skipped: null });
    expect(f.calls).toEqual(["manual", "reorder:2"]);
    expect(f.list()).toEqual(["s1", "s2", "a", "b"]);
  });

  it("writes nothing in dry mode, and leaves the order alone when the warehouse table is empty", async () => {
    const f = fakeShop(["a", "s1"]);
    const [dry] = await pin48hFirst({ q: q([{ productId: "s1" }]), shop: f.shop, live: false, handles: ["express-delivery"] });
    expect(dry.moves).toBe(1);
    const [empty] = await pin48hFirst({ q: q([]), shop: f.shop, live: true, handles: ["express-delivery", "nope"] });
    expect(empty.skipped).toMatch(/no pair/);
    expect(f.calls).toEqual([]);
  });

  it("reads the collection list from the env, off disables", () => {
    expect(pin48hCollections(undefined)).toEqual(["express-delivery", "needoh", "pokemon"]);
    expect(pin48hCollections("off")).toEqual([]);
    expect(pin48hCollections("express-delivery, pokemon")).toEqual(["express-delivery", "pokemon"]);
  });
});
