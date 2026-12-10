import { afterAll, describe, expect, it } from "vitest";
import * as partnerView from "../partnerView";
import * as units from "../units";
import { HAS_DB, closeTestDb, makeItem, makePartner, makeReceivingBatch, makeWorld, op, receiveOne } from "./harness";

describe.skipIf(!HAS_DB)("partner sales recorded by hand", () => {
  afterAll(closeTestDb);

  it("shows the sold pair to its owner only, without internal wording", async () => {
    const w = await makeWorld();
    const owner = w.partner;
    const other = await makePartner(w.db);
    const item = await makeItem(w.db);
    const batch = await makeReceivingBatch(w);
    const { unit } = await receiveOne(w, batch.id, item.id);
    await units.markUnitOut(
      w.db,
      { opKey: op(), unitId: unit.id, outReason: "SOLD", reason: "Vente Galaxus du 05.12.2026", note: "Commande 1, saisie manuelle" },
      { role: "system", operatorId: null, stationId: null }
    );

    const mine = await partnerView.listPartnerSales(w.db, owner.id);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({ id: unit.id, channel: "Galaxus", orderDate: "05.12.2026" });
    expect(JSON.stringify(mine)).not.toContain("Commande");
    expect((await partnerView.getPartnerUnit(w.db, owner.id, unit.id)).status).toBe("SOLD");
    expect((await partnerView.listPartnerSales(w.db, other.id)).items).toEqual([]);
  });
});
