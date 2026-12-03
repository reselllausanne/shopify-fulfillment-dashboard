import { afterAll, afterEach, describe, expect, it } from "vitest";
import * as items from "../items";
import type { CatalogCandidate } from "../types";
import { HAS_DB, closeTestDb, makeItem, makeWorld, randomGtin, testDb } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);
afterEach(() => items.setLiveCatalogLookup(null));

const candidate = (over: Partial<CatalogCandidate> = {}): CatalogCandidate => ({
  source: "ONLINE",
  gtin: "ignored",
  brand: "Nike",
  name: "Air Jordan 1 Retro High OG",
  styleCode: "DZ5485-612",
  colorway: "Chicago",
  sizeSystem: "EU",
  sizeLabel: "EU 42.5",
  sizeEu: "42.5",
  sizeUs: null,
  imageUrl: null,
  kickdbVariantId: null,
  supplierVariantId: null,
  ...over,
});

d("live GTIN lookup: a code our tables do not know is identified online, never guessed", () => {
  it("is not called for a code the warehouse already knows, nor for a catalogue hit", async () => {
    const db = testDb();
    let calls = 0;
    items.setLiveCatalogLookup(async () => {
      calls++;
      return [candidate()];
    });
    const known = await makeItem(db);
    const res = await items.resolveGtin(db, known.gtin!);
    expect(res.status).toBe("ITEM");
    expect(calls).toBe(0);
  });

  it("answers an unknown code with the live candidate, stamped with the scanned code, to confirm", async () => {
    const db = testDb();
    const gtin = randomGtin();
    items.setLiveCatalogLookup(async () => [candidate()]);
    const res = await items.resolveGtin(db, gtin);
    expect(res.status).toBe("CANDIDATES");
    if (res.status !== "CANDIDATES") return;
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]).toMatchObject({ source: "ONLINE", gtin, sizeLabel: "EU 42.5" });
    expect(res.agree).toBe(true);
    // Read-only: nothing was created by looking.
    expect(await items.findItemsByGtin(db, gtin)).toHaveLength(0);
  });

  it("drops unusable live answers and reports what happened when nothing is found", async () => {
    const db = testDb();
    expect(await items.resolveGtin(db, randomGtin())).toMatchObject({ status: "UNKNOWN", liveLookup: "OFF" });

    items.setLiveCatalogLookup(async () => [candidate({ name: "  " })]);
    expect(await items.resolveGtin(db, randomGtin())).toMatchObject({ status: "UNKNOWN", liveLookup: "MISS" });

    items.setLiveCatalogLookup(async () => {
      throw new Error("no online source answered");
    });
    expect(await items.resolveGtin(db, randomGtin())).toMatchObject({ status: "UNKNOWN", liveLookup: "ERROR" });
  });

  it("flags two live sizes behind one code as a disagreement the operator arbitrates", async () => {
    const db = testDb();
    items.setLiveCatalogLookup(async () => [candidate(), candidate({ sizeLabel: "EU 43", sizeEu: "43" })]);
    const res = await items.resolveGtin(db, randomGtin());
    expect(res).toMatchObject({ status: "CANDIDATES", agree: false });
  });

  it("registers the scanned code on confirmation: the next box with that barcode is a table hit", async () => {
    const w = await makeWorld();
    const scanned = randomGtin();
    // The operator picked a catalogue row whose own code differs from the one printed on the box.
    const picked = candidate({ source: "KICKDB", gtin: randomGtin() });
    const { item, created } = await items.createItemFromCandidate(w.db, picked, scanned);
    expect(created).toBe(true);

    const again = await items.resolveGtin(w.db, scanned);
    expect(again).toMatchObject({ status: "ITEM", item: { id: item.id } });
    // The candidate's own code still resolves to the same single article.
    expect(await items.resolveGtin(w.db, picked.gtin)).toMatchObject({ status: "ITEM", item: { id: item.id } });

    // A code another article already owns is never moved by a later confirmation.
    const other = await items.createItemFromCandidate(w.db, candidate({ gtin: randomGtin(), sizeLabel: "EU 44", sizeEu: "44" }), scanned);
    expect(other.item.id).not.toBe(item.id);
    expect(await items.resolveGtin(w.db, scanned)).toMatchObject({ status: "ITEM", item: { id: item.id } });
  });
});
