import { describe, expect, it } from "vitest";
import { createPartnerWithOwner } from "../staff";
import { FakeDb } from "./fakeDb";

describe("createPartnerWithOwner", () => {
  it("opens the account with its deposit agreement: without one the depositor can set no price", async () => {
    const db = new FakeDb();
    const res = await createPartnerWithOwner(db.as(), { key: "abc", name: "Alpha Shop", ownerEmail: "owner@example.ch", staffLabel: "staff" });
    expect(db.tables.warehouseDepositAgreement).toHaveLength(1);
    expect(db.tables.warehouseDepositAgreement[0]).toMatchObject({ partnerId: res.partner.id, version: 1, status: "ACTIVE", saleAllowed: true, commissionRate: null });
  });
});
