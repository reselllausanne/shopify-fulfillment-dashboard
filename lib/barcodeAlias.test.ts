import { describe, expect, it } from "vitest";
import { equivalentGtins } from "./barcodeAlias";

type Row = { productId: string; size: string | null; gtin: string | null; ean: string | null };
/** A database with no learned code, and a catalogue answering `rows`. */
const db = (rows: Row[]) => ({ $queryRaw: async (q: { sql: string }) => (q.sql.includes("KickDBVariant") ? rows : []) }) as never;

describe("equivalentGtins", () => {
  it("adds the other catalogue code of the same size", async () => {
    const out = await equivalentGtins(db([{ productId: "p", size: "38", gtin: "199259836222", ean: "4069162834942" }]), ["4069162834942"]);
    expect(out).toContain("199259836222");
  });
  it("refuses a code the catalogue gives to two sizes", async () => {
    const rows = [
      { productId: "p", size: "38", gtin: "199259836222", ean: "4069162834942" },
      { productId: "p", size: "39", gtin: "199259836284", ean: "4069162834942" },
    ];
    expect(await equivalentGtins(db(rows), ["4069162834942"])).toEqual(["4069162834942"]);
  });
  it("keeps the scanned code when the database cannot be read", async () => {
    const broken = { $queryRaw: async () => Promise.reject(new Error("no table")) } as never;
    expect(await equivalentGtins(broken, ["4069162834942"])).toEqual(["4069162834942"]);
  });
});
