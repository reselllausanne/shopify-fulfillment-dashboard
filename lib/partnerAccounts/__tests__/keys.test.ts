import { describe, expect, it } from "vitest";
import { assertPartnerKeyAvailable, createPartnerWithUniqueKey, findKeyConflicts, normalizePartnerKey, suggestPartnerKey } from "../keys";
import { FakeDb } from "./fakeDb";

describe("partner keys", () => {
  it("normalizes to UPPERCASE and validates", () => {
    expect(normalizePartnerKey(" acme-2 ")).toBe("ACME-2");
    expect(() => normalizePartnerKey("")).toThrow(/requise/);
    expect(() => normalizePartnerKey("a")).toThrow(/invalide/);
    expect(() => normalizePartnerKey("has space")).toThrow(/invalide/);
    expect(() => normalizePartnerKey("x".repeat(21))).toThrow(/invalide/);
  });

  it("finds existing keys whatever their case, including the production duplicates", async () => {
    const db = new FakeDb();
    for (const key of ["flo", "Flo", "FLO", "ner", "Ner", "NER", "XNT"]) db.addPartner(key);
    expect((await findKeyConflicts(db.as(), "FLO")).map((c) => c.key).sort()).toEqual(["FLO", "Flo", "flo"]);
    expect(await findKeyConflicts(db.as(), "NEW")).toEqual([]);
    await expect(assertPartnerKeyAvailable(db.as(), "xnt")).rejects.toMatchObject({ code: "KEY_TAKEN" });
    await expect(assertPartnerKeyAvailable(db.as(), "FRESH")).resolves.toBeUndefined();
  });

  it("refuses a key that exists in another case, and creates new ones uppercase under the advisory lock", async () => {
    const db = new FakeDb();
    db.addPartner("The");
    await expect(createPartnerWithUniqueKey(db.as(), { key: "THE" }, async () => "never")).rejects.toMatchObject({ code: "KEY_TAKEN", status: 409 });
    await expect(createPartnerWithUniqueKey(db.as(), { key: "the" }, async () => "never")).rejects.toMatchObject({ code: "KEY_TAKEN" });
    const created = await createPartnerWithUniqueKey(db.as(), { key: "brand-new" }, async (tx, key) => tx.partner.create({ data: { key, name: "Brand new" } }));
    expect(created.key).toBe("BRAND-NEW");
    expect(db.rawCalls.some((sql) => sql.includes("pg_advisory_xact_lock"))).toBe(true);
    // once created, any casing is refused
    await expect(createPartnerWithUniqueKey(db.as(), { key: "Brand-New" }, async () => "never")).rejects.toMatchObject({ code: "KEY_TAKEN" });
  });

  it("suggests a short uppercase key", () => {
    expect(suggestPartnerKey("Sneaker Corner Sàrl")).toBe("SCS");
    expect(suggestPartnerKey("Acme")).toBe("ACME");
    expect(suggestPartnerKey("???")).toBe("PARTNER");
  });
});
