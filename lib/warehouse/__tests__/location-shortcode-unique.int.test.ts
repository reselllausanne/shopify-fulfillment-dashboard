import { afterAll, describe, expect, it } from "vitest";
import * as locations from "../locations";
import { HAS_DB, closeTestDb, expectCode, makeWorld } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("short code uniqueness per site (what a human reads and types)", () => {
  it("refuses renaming/patching a level onto a short code another live level of the site already has", async () => {
    const w = await makeWorld({ racksPerRow: 1, levelsPerRack: 2 });
    const [a, b] = w.levels;
    await expectCode(locations.updateLocation(w.db, b.id, { shortCode: a.shortCode }), "CONFLICT");
    await expectCode(locations.renameLocation(w.db, b.id, { newCode: `${w.site.code}-Z-R09-T09-N09`, newShortCode: a.shortCode }), "CONFLICT");
    expect((await locations.getLocation(w.db, b.id)).shortCode).toBe(b.shortCode);
  });

  it("refuses a zone label equal to an existing short code", async () => {
    const w = await makeWorld({ racksPerRow: 1, levelsPerRack: 1 });
    await expectCode(locations.createSpecialLocation(w.db, { siteId: w.site.id, kind: "STORAGE", label: w.levels[0].shortCode }), "CONFLICT");
  });

  it("DB guard: a raw insert of a duplicate live short code in the same site is rejected", async () => {
    const w = await makeWorld({ racksPerRow: 1, levelsPerRack: 1 });
    const a = w.levels[0];
    await expect(
      w.db.$executeRawUnsafe(
        `INSERT INTO "WarehouseLocation" ("id","siteId","code","shortCode","kind") VALUES (gen_random_uuid()::text,$1,$2,$3,'LEVEL')`,
        w.site.id,
        `${w.site.code}-Q-R01-T01-N01`,
        a.shortCode
      )
    ).rejects.toThrow();
  });
});
