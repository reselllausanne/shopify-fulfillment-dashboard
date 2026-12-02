import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import { DEFAULT_BOX_RULES } from "../boxProfiles";
import * as boxRules from "../boxRules";
import * as heal from "../heal";
import * as locations from "../locations";
import * as putaway from "../putaway";
import * as units from "../units";
import { HAS_DB, admin, closeTestDb, expectCode, makeItem, makeReceivingBatch, makeWorld, op, testDb, type World } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

/** An item shaped like what the rules read. */
const shoe = (patch: Parameters<typeof makeItem>[1] = {}) => makeItem(testDb(), { brand: "Nike", name: "Dunk Low", sizeEu: "42", sizeLabel: "42", ...patch });

async function receive(w: World, batchId: string, itemId: string, boxProfile?: string | null) {
  return batches.receiveUnit(w.db, { opKey: op("rcv"), batchId, itemId, condition: "NEW", boxProfile }, w.ctx);
}
async function taskOf(unitId: string) {
  return (await testDb().$queryRaw<{ id: string; status: string; proposedLocationId: string | null; holdReason: string | null; cancelReason: string | null }[]>`
    SELECT "id", "status", "proposedLocationId", "holdReason", "cancelReason" FROM "WarehousePutawayTask" WHERE "unitId" = ${unitId} ORDER BY "createdAt" DESC LIMIT 1`)[0];
}
const lvl = (w: World, id: string) => locations.getLocation(w.db, id);
const propose = (w: World, batchId?: string) => putaway.proposeDestinations(w.db, { siteId: w.site.id, batchId: batchId ?? null }, w.ctx);
const unitOut = (w: World, unitId: string) => units.markUnitOut(w.db, { opKey: op("out"), unitId, outReason: "SOLD", reason: "Vendu" }, admin);

d("W-50 — default rule table (migration seed)", () => {
  it("the migration seeds exactly the shipped rules, and restoring them is idempotent", async () => {
    const rows = await testDb().$queryRaw<{ seedKey: string; priority: number; profile: string }[]>`SELECT "seedKey", "priority", "profile" FROM "WarehouseBoxRule" WHERE "seedKey" IS NOT NULL`;
    const bySeed = new Map(rows.map((r) => [r.seedKey, r]));
    for (const r of DEFAULT_BOX_RULES) expect(bySeed.get(r.seedKey), r.seedKey).toMatchObject({ priority: r.priority, profile: r.profile });
    const again = await boxRules.restoreDefaultBoxRules(testDb());
    expect(again).toEqual({ added: 0, updated: 0 });
  });

  it("W-51: the kids rule is TD / PS / C (no GS) in the live rows; a GS pair gets a normal box, a TD / PS pair a small one", async () => {
    const kids = (await testDb().$queryRaw<{ sizeTokens: string; label: string }[]>`SELECT "sizeTokens", "label" FROM "WarehouseBoxRule" WHERE "seedKey" = 'kids-label'`)[0];
    expect(kids).toMatchObject({ sizeTokens: "TD,PS,C", label: "Petite pointure enfant (TD / PS / C)" });
    const profileOfLabel = async (sizeLabel: string | null, sizeEu: string | null = null) => (await boxRules.suggestBoxProfile(testDb(), { facts: { brand: "Nike", name: "Dunk", sizeLabel, sizeEu } })).profile;
    expect(await profileOfLabel("GS 4Y")).toBe("STANDARD");
    expect(await profileOfLabel("6.5Y")).toBe("STANDARD");
    expect(await profileOfLabel("TD 4C")).toBe("SMALL");
    expect(await profileOfLabel("PS 2Y")).toBe("SMALL");
    expect(await profileOfLabel("EU 36")).toBe("STANDARD");
    expect(await profileOfLabel("EU 28")).toBe("SMALL");
  });

  it("W-51: an unedited legacy shipped row is rewritten, an edited one is left alone (rolled back: shared table)", async () => {
    class Rollback extends Error {}
    const rowsOf = (tx: Parameters<typeof boxRules.upgradeLegacyDefaultRulesTx>[0]) =>
      tx.$queryRaw<{ seedKey: string; label: string; sizeTokens: string | null }[]>`SELECT "seedKey", "label", "sizeTokens" FROM "WarehouseBoxRule" WHERE "seedKey" IN ('kids-label', 'eu-le-35') ORDER BY "seedKey"`;
    const legacyize = (tx: Parameters<typeof boxRules.upgradeLegacyDefaultRulesTx>[0]) =>
      tx.$executeRaw`UPDATE "WarehouseBoxRule" SET "label" = 'Pointure enfant (PS/TD/GS/C/K/Y…)', "sizeTokens" = 'PS,TD,GS,C,K,Y,KIDS,JR' WHERE "seedKey" = 'kids-label'`;
    let untouched: unknown;
    let rewritten: unknown;
    await testDb().$transaction(async (tx) => {
      await legacyize(tx);
      expect(await boxRules.upgradeLegacyDefaultRulesTx(tx)).toBe(1);
      rewritten = await rowsOf(tx);
      // user edited the marks: not touched
      await tx.$executeRaw`UPDATE "WarehouseBoxRule" SET "sizeTokens" = 'PS,TD,GS,C' WHERE "seedKey" = 'kids-label'`;
      await tx.$executeRaw`UPDATE "WarehouseBoxRule" SET "label" = 'Mes enfants' WHERE "seedKey" = 'kids-label'`;
      await legacyize(tx);
      await tx.$executeRaw`UPDATE "WarehouseBoxRule" SET "priority" = 11 WHERE "seedKey" = 'kids-label'`;
      expect(await boxRules.upgradeLegacyDefaultRulesTx(tx)).toBe(0);
      untouched = await rowsOf(tx);
      throw new Rollback();
    }).catch((e) => {
      if (!(e instanceof Rollback)) throw e;
    });
    expect(rewritten).toEqual([
      { seedKey: "eu-le-35", label: "Pointure ≤ 35 (TD / PS)", sizeTokens: null },
      { seedKey: "kids-label", label: "Petite pointure enfant (TD / PS / C)", sizeTokens: "TD,PS,C" },
    ]);
    expect(untouched).toEqual([
      { seedKey: "eu-le-35", label: "Pointure ≤ 35 (TD / PS)", sizeTokens: null },
      { seedKey: "kids-label", label: "Pointure enfant (PS/TD/GS/C/K/Y…)", sizeTokens: "PS,TD,GS,C,K,Y,KIDS,JR" },
    ]);
    expect((await testDb().$queryRaw<{ sizeTokens: string }[]>`SELECT "sizeTokens" FROM "WarehouseBoxRule" WHERE "seedKey" = 'kids-label'`)[0].sizeTokens).toBe("TD,PS,C");
  });

  it("suggestion on stored items follows the table, from the item or from raw catalogue facts", async () => {
    const big = await shoe({ sizeEu: "47", sizeLabel: "47" });
    expect(await boxRules.suggestBoxProfile(testDb(), { itemId: big.id })).toMatchObject({ profile: "LARGE", source: "RULE", reason: "Pointure ≥ 46" });
    expect(await boxRules.suggestBoxProfile(testDb(), { facts: { brand: "Birkenstock", name: "Arizona", sizeEu: "40" } })).toMatchObject({ profile: "SMALL" });
    expect((await boxRules.suggestBoxProfile(testDb(), { facts: {} })).profile).toBe("STANDARD");
  });
});

d("W-50 — reception pre-fills the format from the rules; the operator can always override", () => {
  it("each default rule lands on the unit at reception, with its source", async () => {
    const w = await makeWorld({ levelsPerRack: 1 });
    const batch = await makeReceivingBatch(w);
    const cases: [string, Parameters<typeof makeItem>[1], string][] = [
      ["plain pair", {}, "STANDARD"],
      ["EU 46+", { sizeEu: "46", sizeLabel: "46" }, "LARGE"],
      ["Yeezy", { brand: "adidas Yeezy", name: "Boost 350 V2" }, "LARGE"],
      ["Birkenstock", { brand: "Birkenstock", name: "Arizona" }, "SMALL"],
      ["kids EU 28", { sizeEu: "28", sizeLabel: "28" }, "SMALL"],
      ["kids label", { sizeEu: null, sizeLabel: "10.5C" }, "SMALL"],
      ["toddler TD", { sizeEu: null, sizeLabel: "TD 4C" }, "SMALL"],
      ["preschool PS", { sizeEu: null, sizeLabel: "PS 2Y" }, "SMALL"],
      ["grade school GS", { sizeEu: null, sizeLabel: "GS 4Y" }, "STANDARD"],
      ["grade school 6.5Y", { sizeEu: null, sizeLabel: "6.5Y" }, "STANDARD"],
      ["Pokémon", { brand: "Pokémon", name: "Booster Display", sizeLabel: null, sizeEu: null }, "OTHER"],
      ["no size, no brand", { brand: null, sizeLabel: null, sizeEu: null }, "STANDARD"],
    ];
    for (const [label, patch, expected] of cases) {
      const item = await shoe(patch as any);
      const r = await receive(w, batch.id, item.id);
      expect(r.unit.boxProfile, label).toBe(expected);
      const row = (await testDb().$queryRaw<{ boxProfileSource: string }[]>`SELECT "boxProfileSource" FROM "WarehouseUnit" WHERE "id" = ${r.unit.id}`)[0];
      expect(row.boxProfileSource, label).toBe(expected === "STANDARD" ? "DEFAULT" : "RULE");
    }
  });

  it("an explicit choice always wins (AUTO or empty = rules), and is marked MANUAL", async () => {
    const w = await makeWorld({ levelsPerRack: 1 });
    const batch = await makeReceivingBatch(w);
    const big = await shoe({ sizeEu: "48", sizeLabel: "48" });
    const manual = await receive(w, batch.id, big.id, "STANDARD");
    expect(manual.unit.boxProfile).toBe("STANDARD");
    expect((await testDb().$queryRaw<{ s: string }[]>`SELECT "boxProfileSource" AS s FROM "WarehouseUnit" WHERE "id" = ${manual.unit.id}`)[0].s).toBe("MANUAL");
    expect((await receive(w, batch.id, big.id, "AUTO")).unit.boxProfile).toBe("LARGE");
    expect((await receive(w, batch.id, big.id, "")).unit.boxProfile).toBe("LARGE");
    expect((await receive(w, batch.id, big.id, null)).unit.boxProfile).toBe("LARGE");
    expect((await receive(w, batch.id, big.id, "petite")).unit.boxProfile).toBe("SMALL");
    await expectCode(receive(w, batch.id, big.id, "énorme"), "INVALID_INPUT");
  });

  it("an admin edit of the rule table changes the NEXT reception (priority, new rule, disabled rule)", async () => {
    const w = await makeWorld({ levelsPerRack: 1 });
    const batch = await makeReceivingBatch(w);
    const brand = `Marque${Date.now()}`;
    const item = await shoe({ brand, name: "Modèle spécial" });
    expect((await receive(w, batch.id, item.id)).unit.boxProfile).toBe("STANDARD");
    const rule = await boxRules.createBoxRule(testDb(), { brandContains: brand.toLowerCase(), profile: "SMALL", priority: 5, label: "Test marque" });
    expect((await receive(w, batch.id, item.id)).unit.boxProfile).toBe("SMALL");
    await boxRules.updateBoxRule(testDb(), rule.id, { profile: "LARGE" });
    expect((await receive(w, batch.id, item.id)).unit.boxProfile).toBe("LARGE");
    await boxRules.updateBoxRule(testDb(), rule.id, { active: false });
    expect((await receive(w, batch.id, item.id)).unit.boxProfile).toBe("STANDARD");
    await boxRules.deleteBoxRule(testDb(), rule.id);
    expect((await boxRules.listBoxRules(testDb())).find((r) => r.id === rule.id)).toBeUndefined();
  });

  it("rule validation: criterion required, size range sane, format known", async () => {
    await expectCode(boxRules.createBoxRule(testDb(), { profile: "LARGE" }), "INVALID_INPUT");
    await expectCode(boxRules.createBoxRule(testDb(), { profile: "ANY", brandContains: "x" }), "INVALID_INPUT");
    await expectCode(boxRules.createBoxRule(testDb(), { profile: "LARGE", sizeEuMin: 50, sizeEuMax: 40 }), "INVALID_INPUT");
    await expectCode(boxRules.createBoxRule(testDb(), { profile: "LARGE", sizeEuMin: 5 }), "INVALID_INPUT");
    await expectCode(boxRules.createBoxRule(testDb(), { profile: "LARGE", brandContains: "x", priority: 0 }), "INVALID_INPUT");
  });
});

d("W-50 — putaway matches formats, both directions, nothing stuck", () => {
  it("full cycle per format: receive → proposed on a matching level → level fills → sale frees a place → next box takes it again", async () => {
    for (const [profile, patch] of [
      ["LARGE", { sizeEu: "47", sizeLabel: "47" }],
      ["SMALL", { brand: "Birkenstock", name: "Arizona" }],
      ["OTHER", { brand: "Pokémon", name: "Booster", sizeEu: null, sizeLabel: null }],
    ] as const) {
      const w = await makeWorld({ levelsPerRack: 3, capacity: 2 });
      const [std, special, spare] = w.levels;
      await locations.setLevelsProfile(w.db, { ids: [special.id], sizeProfile: profile });
      const batch = await makeReceivingBatch(w);
      const item = await shoe(patch as any);
      const a = await receive(w, batch.id, item.id);
      const b = await receive(w, batch.id, item.id);
      expect(a.unit.boxProfile).toBe(profile);
      await propose(w, batch.id);
      // Both go to the matching level even though the standard level comes first in walk order.
      expect((await taskOf(a.unit.id)).proposedLocationId).toBe(special.id);
      expect((await taskOf(b.unit.id)).proposedLocationId).toBe(special.id);
      for (const r of [a, b]) await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: r.unit.id, locationId: special.id }, w.ctx);
      expect(await lvl(w, special.id)).toMatchObject({ occupiedCount: 2, freeCount: 0 });

      // Level full: the third box has nowhere to go, the counter says so.
      const c = await receive(w, batch.id, item.id);
      await propose(w, batch.id);
      expect((await taskOf(c.unit.id)).proposedLocationId).toBeNull();
      const backlog = await boxRules.getPutawayBacklog(w.db, w.site.id);
      expect(backlog.rows.find((r) => r.profile === profile)).toMatchObject({ waiting: 1, freePlaces: 0, noRoom: 1, levels: 1 });
      expect(backlog.rows.find((r) => r.profile === profile)!.message).toContain("1 boîte en attente");
      expect(backlog.noRoomTotal).toBe(1);

      // A sale frees a place: the counter clears by itself, the next proposal picks that level again.
      await unitOut(w, a.unit.id);
      expect((await boxRules.getPutawayBacklog(w.db, w.site.id)).noRoomTotal).toBe(0);
      await propose(w, batch.id);
      expect((await taskOf(c.unit.id)).proposedLocationId).toBe(special.id);
      await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: c.unit.id, locationId: special.id }, w.ctx);
      expect(await lvl(w, special.id)).toMatchObject({ occupiedCount: 2, reservedCount: 0 });
      // The other levels were never used by these boxes.
      expect((await lvl(w, std.id)).occupiedCount + (await lvl(w, spare.id)).occupiedCount).toBe(0);
    }
  });

  it("a manually full matching level is released by a sale, and the waiting box gets it", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 10 });
    const small = w.levels[1];
    await locations.setLevelsProfile(w.db, { ids: [small.id], sizeProfile: "SMALL" });
    const batch = await makeReceivingBatch(w);
    const item = await shoe({ brand: "Birkenstock", name: "Boston" });
    const stored = await receive(w, batch.id, item.id);
    await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: stored.unit.id, locationId: small.id }, w.ctx);
    await putaway.setLevelFull(w.db, { opKey: op("full"), locationIds: [small.id], full: true, reason: "Rempli" }, w.ctx);
    const waiting = await receive(w, batch.id, item.id);
    await propose(w, batch.id);
    expect((await taskOf(waiting.unit.id)).proposedLocationId).toBeNull();
    expect((await boxRules.getPutawayBacklog(w.db, w.site.id)).rows.find((r) => r.profile === "SMALL")).toMatchObject({ noRoom: 1 });
    await unitOut(w, stored.unit.id);
    expect((await lvl(w, small.id)).manuallyFull).toBe(false);
    expect((await boxRules.getPutawayBacklog(w.db, w.site.id)).noRoomTotal).toBe(0);
    await propose(w, batch.id);
    expect((await taskOf(waiting.unit.id)).proposedLocationId).toBe(small.id);
  });

  it("a LARGE box never goes on a STANDARD level without explicit confirmation (recorded on the movement)", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const std = w.levels[0];
    const batch = await makeReceivingBatch(w);
    const big = await receive(w, batch.id, (await shoe({ sizeEu: "49", sizeLabel: "49" })).id);
    await propose(w, batch.id);
    expect((await taskOf(big.unit.id)).proposedLocationId).toBeNull();
    const refused = await expectCode(putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: big.unit.id, locationId: std.id }, w.ctx), "SIZE_PROFILE_MISMATCH");
    expect(refused.details).toMatchObject({ confirm: "acceptProfileMismatch", levelProfile: "STANDARD", boxProfile: "LARGE" });
    expect(refused.message).toContain("Grande boîte");
    const ok = await putaway.confirmPutaway(w.db, { opKey: op("put"), unitId: big.unit.id, locationId: std.id, acceptProfileMismatch: true }, w.ctx);
    expect(ok.result).toBe("MOVED");
    const mv = (await testDb().$queryRaw<{ changes: any }[]>`SELECT "changes" FROM "WarehouseMovement" WHERE "unitId" = ${big.unit.id} AND "type" = 'PUTAWAY'`)[0];
    expect(mv.changes).toMatchObject({ profileMismatch: { level: "STANDARD", box: "LARGE" } });
  });

  it("a level set to ANY takes every format", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    await locations.setLevelsProfile(w.db, { ids: [w.levels[0].id], sizeProfile: "ANY" });
    const batch = await makeReceivingBatch(w);
    const ids = [
      await receive(w, batch.id, (await shoe({ sizeEu: "49", sizeLabel: "49" })).id),
      await receive(w, batch.id, (await shoe({ brand: "Birkenstock", name: "Arizona" })).id),
      await receive(w, batch.id, (await shoe({ brand: "Pokémon", name: "Booster", sizeEu: null, sizeLabel: null })).id),
      await receive(w, batch.id, (await shoe()).id),
    ];
    await propose(w, batch.id);
    for (const r of ids) expect((await taskOf(r.unit.id)).proposedLocationId).toBe(w.levels[0].id);
  });

  it("a format with no place does not freeze the formats queued behind it", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    // Two large boxes first (no large level exists), then five standard boxes.
    const big = await shoe({ sizeEu: "47", sizeLabel: "47" });
    const L1 = await receive(w, batch.id, big.id);
    const L2 = await receive(w, batch.id, big.id);
    const std = await shoe();
    const S = [] as Awaited<ReturnType<typeof receive>>[];
    for (let i = 0; i < 5; i += 1) S.push(await receive(w, batch.id, std.id));
    const r = await propose(w, batch.id);
    expect(r.reserved).toBe(5);
    expect(r.noSlot).toBe(2);
    for (const s of S) expect((await taskOf(s.unit.id)).status).toBe("RESERVED");
    for (const l of [L1, L2]) expect(await taskOf(l.unit.id)).toMatchObject({ status: "PENDING", holdReason: "NO_SLOT" });
    const overview = await (await import("../overview")).getOverview(w.db, w.site.id);
    expect(overview.putaway.byFormat.rows.find((x) => x.profile === "LARGE")).toMatchObject({ noRoom: 2, levels: 0 });
    expect(overview.alerts.find((a) => a.code === "PUTAWAY_NO_LEVEL_LARGE")).toMatchObject({ count: 2 });
    expect(overview.alerts.find((a) => a.code === "PUTAWAY_NO_LEVEL_LARGE")!.message).toContain("Aucun niveau « Grande boîte »");
    // Creating the zone clears the alert and the next proposal places them.
    await locations.createLevel(w.db, { siteId: w.site.id, sector: "Z", rowNo: 1, rackNo: 1, levelNo: 1, capacity: 4, sizeProfile: "LARGE" });
    expect((await boxRules.getPutawayBacklog(w.db, w.site.id)).noRoomTotal).toBe(0);
    const again = await propose(w, batch.id);
    expect(again.reserved).toBe(2);
  });

  it("changing the format of a level releases the places reserved for boxes it no longer takes", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [first, second] = w.levels;
    const batch = await makeReceivingBatch(w);
    const a = await receive(w, batch.id, (await shoe()).id);
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).proposedLocationId).toBe(first.id);
    expect((await lvl(w, first.id)).reservedCount).toBe(1);
    const r = await locations.setLevelsProfile(w.db, { ids: [first.id], sizeProfile: "LARGE" });
    expect(r).toMatchObject({ updated: 1, releasedReservations: 1 });
    expect(await taskOf(a.unit.id)).toMatchObject({ status: "PENDING", proposedLocationId: null, holdReason: "FORMAT_CHANGED" });
    expect((await lvl(w, first.id)).reservedCount).toBe(0);
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).proposedLocationId).toBe(second.id);
    await expectCode(locations.setLevelsProfile(w.db, { ids: [first.id], sizeProfile: "énorme" }), "INVALID_INPUT");
    await expectCode(locations.updateLocation(w.db, first.id, { sizeProfile: "énorme" }), "INVALID_INPUT");
  });

  it("changing a box's format by hand, or correcting its variant, re-proposes it on the right level", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [std, large] = w.levels;
    await locations.setLevelsProfile(w.db, { ids: [large.id], sizeProfile: "LARGE" });
    const batch = await makeReceivingBatch(w);
    const item = await shoe();
    const a = await receive(w, batch.id, item.id);
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).proposedLocationId).toBe(std.id);
    await units.setUnitCondition(w.db, { opKey: op("fmt"), unitId: a.unit.id, boxProfile: "LARGE" }, w.ctx);
    expect(await taskOf(a.unit.id)).toMatchObject({ status: "PENDING", proposedLocationId: null });
    expect((await lvl(w, std.id)).reservedCount).toBe(0);
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).proposedLocationId).toBe(large.id);

    // Wrong size received, corrected to a 47: a rule-driven format follows the variant.
    const b = await receive(w, batch.id, item.id);
    expect(b.unit.boxProfile).toBe("STANDARD");
    const big = await shoe({ sizeEu: "47", sizeLabel: "47" });
    await units.correctUnitItem(w.db, { opKey: op("fix"), unitId: b.unit.id, itemId: big.id, reason: "Mauvaise pointure" }, w.ctx);
    expect((await units.getUnitSummary(w.db, b.unit.id)).boxProfile).toBe("LARGE");
    // A hand-set format is not touched by a correction.
    const c = await receive(w, batch.id, item.id, "SMALL");
    await units.correctUnitItem(w.db, { opKey: op("fix"), unitId: c.unit.id, itemId: big.id, reason: "Mauvaise pointure" }, w.ctx);
    expect((await units.getUnitSummary(w.db, c.unit.id)).boxProfile).toBe("SMALL");
  });

  it("rule table changed after reception: « re-apply » re-evaluates waiting boxes (never the hand-set ones)", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [std, small] = w.levels;
    await locations.setLevelsProfile(w.db, { ids: [small.id], sizeProfile: "SMALL" });
    const batch = await makeReceivingBatch(w);
    const brand = `Rule${Date.now()}`;
    const item = await shoe({ brand, name: "Nouveau" });
    const auto = await receive(w, batch.id, item.id);
    const manual = await receive(w, batch.id, item.id, "STANDARD");
    await propose(w, batch.id);
    expect((await taskOf(auto.unit.id)).proposedLocationId).toBe(std.id);
    const rule = await boxRules.createBoxRule(testDb(), { brandContains: brand.toLowerCase(), profile: "SMALL", priority: 3 });
    const r = await boxRules.reapplyBoxRules(w.db, { siteId: w.site.id });
    expect(r.changed).toBe(1);
    expect((await units.getUnitSummary(w.db, auto.unit.id)).boxProfile).toBe("SMALL");
    expect((await units.getUnitSummary(w.db, manual.unit.id)).boxProfile).toBe("STANDARD");
    expect(await taskOf(auto.unit.id)).toMatchObject({ status: "PENDING", proposedLocationId: null });
    await propose(w, batch.id);
    expect((await taskOf(auto.unit.id)).proposedLocationId).toBe(small.id);
    expect((await lvl(w, std.id)).reservedCount).toBe(1);
    await boxRules.deleteBoxRule(testDb(), rule.id);
  });
});

d("W-51 — re-apply after the GS correction", () => {
  it("a waiting GS pair that the old rule put in a small box goes back to Standard; TD / PS and hand-set boxes stay", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    const gs = await receive(w, batch.id, (await shoe({ sizeEu: null, sizeLabel: "GS 4Y" })).id);
    const td = await receive(w, batch.id, (await shoe({ sizeEu: null, sizeLabel: "TD 4C" })).id);
    const gsHand = await receive(w, batch.id, (await shoe({ sizeEu: null, sizeLabel: "GS 5Y" })).id, "SMALL");
    expect(gs.unit.boxProfile).toBe("STANDARD");
    expect(td.unit.boxProfile).toBe("SMALL");
    // State a pair received under the old rule left behind (small box, source RULE).
    await testDb().$executeRaw`UPDATE "WarehouseUnit" SET "boxProfile" = 'SMALL', "boxProfileSource" = 'RULE' WHERE "id" = ${gs.unit.id}`;
    const r = await boxRules.reapplyBoxRules(w.db, { siteId: w.site.id });
    expect(r.changed).toBe(1);
    expect((await units.getUnitSummary(w.db, gs.unit.id)).boxProfile).toBe("STANDARD");
    expect((await units.getUnitSummary(w.db, td.unit.id)).boxProfile).toBe("SMALL");
    expect((await units.getUnitSummary(w.db, gsHand.unit.id)).boxProfile).toBe("SMALL");
  });
});

d("W-50 — nothing stays orphaned (tasks, quarantine, retired levels, counters)", () => {
  it("quarantine closes the task; leaving quarantine on the cart reopens one (no box forgotten)", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    const a = await receive(w, batch.id, (await shoe()).id);
    expect((await taskOf(a.unit.id)).status).toBe("PENDING");
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: a.unit.id, qcState: "QUARANTINE", reason: "Doute" }, w.ctx);
    expect(await taskOf(a.unit.id)).toMatchObject({ status: "CANCELLED", cancelReason: "QUARANTINE" });
    expect((await putaway.listPutawayQueue(w.db, { siteId: w.site.id, batchId: batch.id })).counts.total).toBe(0);
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: a.unit.id, qcState: "PASSED" }, w.ctx);
    expect((await taskOf(a.unit.id)).status).toBe("PENDING");
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).status).toBe("RESERVED");
    expect((await heal.findPutawayIssues(w.db, w.site.id))).toHaveLength(0);
  });

  it("a reserved place is given back when the pair is quarantined while holding it", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    const a = await receive(w, batch.id, (await shoe()).id);
    await propose(w, batch.id);
    expect((await lvl(w, w.levels[0].id)).reservedCount).toBe(1);
    await units.setUnitQcState(w.db, { opKey: op("qc"), unitId: a.unit.id, qcState: "QUARANTINE", reason: "Doute" }, w.ctx);
    expect((await lvl(w, w.levels[0].id)).reservedCount).toBe(0);
  });

  it("level retired / blocked while a place is reserved: task returns to PENDING and is re-proposed elsewhere", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [first, second] = w.levels;
    const batch = await makeReceivingBatch(w);
    const a = await receive(w, batch.id, (await shoe()).id);
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).proposedLocationId).toBe(first.id);
    await locations.retireLevels(w.db, { ids: [first.id], reason: "Rack démonté" });
    expect(await taskOf(a.unit.id)).toMatchObject({ status: "PENDING", proposedLocationId: null });
    await propose(w, batch.id);
    expect((await taskOf(a.unit.id)).proposedLocationId).toBe(second.id);
    await locations.setLocationStatus(w.db, second.id, { status: "BLOCKED", reason: "Maintenance" });
    expect((await taskOf(a.unit.id)).status).toBe("PENDING");
    expect((await heal.findPutawayIssues(w.db, w.site.id))).toHaveLength(0);
  });

  it("every exit path closes the task: out, missing, relocated to a level, transferred", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    const item = await shoe();
    const outU = await receive(w, batch.id, item.id);
    const missU = await receive(w, batch.id, item.id);
    const moveU = await receive(w, batch.id, item.id);
    await propose(w, batch.id);
    await unitOut(w, outU.unit.id);
    await units.markUnitMissing(w.db, { opKey: op("mis"), unitId: missU.unit.id, reason: "Perdue" }, w.ctx);
    await putaway.relocateUnit(w.db, { opKey: op("rel"), unitId: moveU.unit.id, toLocationId: w.levels[1].id, reason: "Posée à la main" }, w.ctx);
    for (const u of [outU, missU, moveU]) expect((await taskOf(u.unit.id)).status, u.unit.shortRef).toBe("CANCELLED");
    expect(await heal.findPutawayIssues(w.db, w.site.id)).toHaveLength(0);
    const drift = await locations.reconcileLocationCounters(w.db, { siteId: w.site.id, fix: false });
    expect(drift.drifts).toHaveLength(0);
  });

  it("heal: finds and repairs forgotten boxes, gone units, stale reservations, and recounts", async () => {
    const w = await makeWorld({ levelsPerRack: 2, capacity: 5 });
    const [first] = w.levels;
    const batch = await makeReceivingBatch(w);
    const item = await shoe();
    const forgotten = await receive(w, batch.id, item.id);
    const gone = await receive(w, batch.id, item.id);
    const reserved = await receive(w, batch.id, item.id);
    await propose(w, batch.id);
    const db = testDb();
    // Corruptions that no gesture creates today, but a restore, a crash or a future bug could.
    await db.$executeRaw`UPDATE "WarehousePutawayTask" SET "status" = 'CANCELLED' WHERE "unitId" = ${forgotten.unit.id}`;
    await db.$executeRaw`UPDATE "WarehouseUnit" SET "presence" = 'OUT', "outReason" = 'OTHER', "currentLocationId" = NULL WHERE "id" = ${gone.unit.id}`;
    await db.$executeRaw`UPDATE "WarehouseLocation" SET "status" = 'BLOCKED' WHERE "id" = ${first.id}`;
    await db.$executeRaw`UPDATE "WarehouseLocation" SET "reservedCount" = 9 WHERE "id" = ${w.levels[1].id}`;

    const dry = await heal.healSite(w.db, { siteId: w.site.id, fix: false }, w.ctx);
    expect(dry.byType).toMatchObject({ MISSING_TASK: 1, UNIT_GONE: 1, TARGET_UNUSABLE: 1 });
    expect(dry.fixed).toBe(0);
    expect(dry.counters.drifts.length).toBeGreaterThan(0);

    const fixed = await heal.healSite(w.db, { siteId: w.site.id, fix: true }, w.ctx);
    expect(fixed.fixed).toBe(3);
    expect(await taskOf(gone.unit.id)).toMatchObject({ status: "CANCELLED" });
    expect((await taskOf(forgotten.unit.id)).status).toMatch(/PENDING|RESERVED/);
    expect(await taskOf(reserved.unit.id)).toMatchObject({ status: "RESERVED", proposedLocationId: w.levels[1].id });
    const after = await heal.healSite(w.db, { siteId: w.site.id, fix: false }, w.ctx);
    expect(after.issues).toHaveLength(0);
    expect(after.counters.drifts).toHaveLength(0);
  });

  it("an expired reservation is given back by heal and the box is proposed again", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 1 });
    const batch = await makeReceivingBatch(w);
    const a = await receive(w, batch.id, (await shoe()).id);
    const b = await receive(w, batch.id, (await shoe()).id);
    await propose(w, batch.id);
    expect((await lvl(w, w.levels[0].id)).freeCount).toBe(0);
    await testDb().$executeRaw`UPDATE "WarehousePutawayTask" SET "reservationExpiresAt" = now() - interval '1 hour' WHERE "unitId" = ${a.unit.id}`;
    expect((await heal.findPutawayIssues(w.db, w.site.id)).map((i) => i.type)).toContain("EXPIRED");
    const r = await heal.healSite(w.db, { siteId: w.site.id, fix: true }, w.ctx);
    expect(r.proposed?.reserved).toBeGreaterThanOrEqual(1);
    const tasks = [await taskOf(a.unit.id), await taskOf(b.unit.id)];
    expect(tasks.filter((t) => t.status === "RESERVED")).toHaveLength(1);
    expect((await lvl(w, w.levels[0].id)).reservedCount).toBe(1);
  });

  it("level of a format that has no level at all is reported, never silently skipped (overview counter)", async () => {
    const w = await makeWorld({ levelsPerRack: 1, capacity: 5 });
    const batch = await makeReceivingBatch(w);
    for (let i = 0; i < 3; i += 1) await receive(w, batch.id, (await shoe({ brand: "Birkenstock", name: `Arizona ${i}` })).id);
    await propose(w, batch.id);
    const o = await (await import("../overview")).getOverview(w.db, w.site.id);
    const row = o.putaway.byFormat.rows.find((r) => r.profile === "SMALL")!;
    expect(row).toMatchObject({ waiting: 3, noRoom: 3, levels: 0, otherFormatFree: 5 });
    expect(row.message).toBe(
      "Aucun niveau « Petite boîte » avec de la place : 3 boîtes en attente — réglez un niveau en « Petite boîte » ou créez une zone. (5 place(s) existent sur d'autres formats : rangement possible avec confirmation.)"
    );
    // The operator may still place one explicitly on a non-matching level (confirmation gesture).
    const q = await putaway.listPutawayQueue(w.db, { siteId: w.site.id, batchId: batch.id });
    expect(q.backlog.noRoomTotal).toBe(3);
    expect(q.tasks[0].unit.boxProfile).toBe("SMALL");
  });
});
