import { describe, expect, it, vi } from "vitest";
import type { ShippingPair, ShippingRow } from "@/lib/warehouse/shipping";
import { parcelIndex, printTurns, rowOfParcel, slots } from "./line";
import { leavesInAPost } from "./pack";

const row = (key: string, extra: Partial<ShippingRow> = {}): ShippingRow =>
  ({ channel: "SHOPIFY", key, orderRef: key, orderKey: key, lineRef: key, step: "ARRIVED", pair: null, tracking: null, gtin: null, express: false, ...extra }) as ShippingRow;
const pair = { unitId: "u1" } as ShippingPair;
const find = (rows: ShippingRow[], code: string) => rowOfParcel(parcelIndex(rows), rows, code)?.key ?? null;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the order a parcel number belongs to, without asking the server", () => {
  const rows = [
    row("ups", { tracking: "1ZR1H0146700000001" }),
    row("dhl", { tracking: "1234567890", step: "ON_THE_WAY" }),
    row("two-a", { tracking: "1ZR1H0146700000099" }),
    row("two-b", { tracking: "1ZR1H0146700000099" }),
    row("shelf", { tracking: "1ZR1H0146700000055", step: "PICK", pair }),
    row("cancelled", { tracking: "1ZR1H0146700000066", step: "SUPPLIER_CANCELLED" }),
    row("shoe", { gtin: "0195866123458" }),
    row("clash", { tracking: "195866123458" }),
  ];
  it("finds the pair however the label prints the number", () => {
    expect(find(rows, "1ZR1H0146700000001")).toBe("ups");
    expect(find(rows, "1YR1H0146700000001")).toBe("ups");
    expect(find(rows, "JJD1234567890")).toBe("dhl");
  });
  it("leaves the choice to the server when the book is not sure alone", () => {
    expect(find(rows, "1ZR1H0146700000099")).toBeNull();
    expect(find(rows, "1ZR1H0146700000055")).toBeNull();
    expect(find(rows, "1ZR1H0146700000066")).toBeNull();
    expect(find(rows, "1ZR1H0146700000777")).toBeNull();
    // A product barcode names a model, never one parcel.
    expect(find(rows, "0195866123458")).toBeNull();
    expect(find(rows, "195866123458")).toBeNull();
  });
});

describe("labels come out in the order of the scans", () => {
  it("a label ready first waits for the parcels scanned before", async () => {
    const turns = printTurns();
    const [a, b, c] = [turns.take(), turns.take(), turns.take()];
    const out: string[] = [];
    const print = async (name: string, t: typeof a) => {
      await t.mine();
      out.push(name);
      t.done();
    };
    const all = [print("c", c), print("b", b)];
    await tick();
    expect(out).toEqual([]);
    all.push(print("a", a));
    await Promise.all(all);
    expect(out).toEqual(["a", "b", "c"]);
  });
  it("a refused parcel frees the next one, a hanging one does not hold it for good", async () => {
    const turns = printTurns(20);
    const [a, b, c] = [turns.take(), turns.take(), turns.take()];
    a.done();
    await b.mine();
    // b never finishes.
    await c.mine();
    expect(true).toBe(true);
  });
  it("a few labels at once; a label waiting to print frees its place", async () => {
    const s = slots(2);
    const started: number[] = [];
    let let1!: () => void;
    const job = (n: number, until?: Promise<void>) =>
      s.run(async (release) => {
        started.push(n);
        if (until) await until;
        release();
      });
    const hold = new Promise<void>((r) => (let1 = r));
    const runs = [job(1, hold), job(2, hold), job(3)];
    await tick();
    expect(started).toEqual([1, 2]);
    let1();
    await Promise.all(runs);
    expect(started).toEqual([1, 2, 3]);
    const failing = vi.fn(async () => {
      throw new Error("x");
    });
    for (let i = 0; i < 3; i += 1) await expect(s.run(failing)).rejects.toThrow("x");
    await expect(s.run(async () => "ok")).resolves.toBe("ok");
  });
});

describe("A-Post: express orders and our own stock only", () => {
  it("everything else on Shopify leaves in B-Post", () => {
    expect(leavesInAPost(row("a"))).toBe(false);
    expect(leavesInAPost(row("a", { express: true }))).toBe(true);
    expect(leavesInAPost(row("a", { step: "PICK", pair }))).toBe(true);
    expect(leavesInAPost(row("a"), "unit-in-hand")).toBe(true);
    expect(leavesInAPost(row("a", { channel: "GALAXUS_DIRECT", express: true }))).toBe(false);
  });
});
