import { afterAll, describe, expect, it } from "vitest";
import * as batches from "../batches";
import * as inbound from "../inbound";
import { HAS_DB, closeTestDb, expectCode, makeItem, makePartner, makeWorld, op, randomGtin } from "./harness";

const d = describe.skipIf(!HAS_DB);
afterAll(closeTestDb);

d("a depositor announces a shipment, the warehouse receives against it", () => {
  it("announce → list (only his) → open the reception → boxes tick the lines → close = received", async () => {
    const w = await makeWorld();
    const other = await makePartner(w.db, "Autre");
    const item = await makeItem(w.db, { sizeLabel: "36" });
    const gtin = (await w.db.$queryRaw<{ value: string }[]>`SELECT "value" FROM "WarehouseItemAlias" WHERE "itemId" = ${item.id} AND "namespace" = 'GTIN'`)[0].value;
    const spare = randomGtin();

    const s = await inbound.createInboundShipment(w.db, {
      partnerId: w.partner.id,
      siteId: w.site.id,
      carrier: "La Poste",
      trackingNumber: "99.00.123",
      shipDate: "2026-12-01",
      lines: [
        { gtin, itemId: item.id, description: item.name, sizeLabel: "36", qty: 2 },
        { gtin: spare, description: "Dunk Low Panda", sizeLabel: "42", qty: 1 },
      ],
    });
    expect(s).toMatchObject({ status: "ANNOUNCED", totalExpected: 3, totalReceived: null, carrier: "La Poste" });
    expect(s.reference).toMatch(/^ENV-/);

    // Isolation: another depositor sees nothing, and cannot cancel it.
    expect(await inbound.listInboundShipments(w.db, { partnerId: other.id })).toEqual([]);
    await expectCode(inbound.cancelInboundShipment(w.db, other.id, s.id), "NOT_FOUND");

    const opened = await inbound.openInboundReception(w.db, s.id, w.ctx);
    expect(opened.status).toBe("RECEIVING");
    expect(opened.batchId).toBeTruthy();
    await expectCode(inbound.openInboundReception(w.db, s.id, w.ctx), "CONFLICT"); // not twice
    await expectCode(inbound.cancelInboundShipment(w.db, w.partner.id, s.id), "CONFLICT"); // too late to withdraw

    // Two boxes of the announced model are received: its line counts them, the other line stays at zero.
    await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: opened.batchId!, itemId: item.id, condition: "NEW" }, w.ctx);
    await batches.receiveUnit(w.db, { opKey: op("rcv"), batchId: opened.batchId!, itemId: item.id, condition: "NEW" }, w.ctx);
    const mid = (await inbound.listInboundShipments(w.db, { partnerId: w.partner.id }))[0];
    expect(mid.totalReceived).toBe(2);
    expect(mid.lines.map((l) => [l.qty, l.received])).toEqual([[2, 2], [1, 0]]);

    await batches.closeBatch(w.db, { batchId: opened.batchId!, reason: "Une paire manquante" }, w.ctx);
    expect((await inbound.listInboundShipments(w.db, { partnerId: w.partner.id }))[0].status).toBe("RECEIVED");
  });

  it("the depositor can withdraw an announcement before it is opened; invalid lines are refused", async () => {
    const w = await makeWorld();
    const base = { partnerId: w.partner.id, siteId: w.site.id };
    await expectCode(inbound.createInboundShipment(w.db, { ...base, lines: [] }), "INVALID_INPUT");
    await expectCode(inbound.createInboundShipment(w.db, { ...base, lines: [{ qty: 1 }] }), "INVALID_INPUT");
    await expectCode(inbound.createInboundShipment(w.db, { ...base, lines: [{ description: "Dunk", qty: 0 }] }), "INVALID_INPUT");
    await expectCode(inbound.createInboundShipment(w.db, { ...base, lines: [{ gtin: "12", description: "Dunk", qty: 1 }] }), "INVALID_INPUT");
    const s = await inbound.createInboundShipment(w.db, { ...base, lines: [{ description: "Dunk Low Panda 42", qty: 3 }] });
    expect(await inbound.cancelInboundShipment(w.db, w.partner.id, s.id)).toMatchObject({ status: "CANCELLED" });
    await expectCode(inbound.openInboundReception(w.db, s.id, w.ctx), "CONFLICT");
    expect((await inbound.listInboundShipments(w.db, { staff: true, siteId: w.site.id, status: "ANNOUNCED" })).some((x) => x.id === s.id)).toBe(false);
  });
});
