import { beforeEach, describe, expect, it, vi } from "vitest";

const { savTask } = vi.hoisted(() => ({
  savTask: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("@/app/lib/prisma", () => ({ prisma: { savTask } }));

import { closeReturnTasksForFile, openReturnDecisionTask, parcelTaskBackTitle } from "../tasks";

const parcelRow = {
  id: "t-parcel",
  kind: "PARCEL_RETURNED",
  status: "OPEN",
  orderName: "211307283",
  channel: "GALAXUS_DIRECT",
  orderRef: "211307283",
  unitId: null,
  lineId: null,
  marketplaceReturnId: "file-1",
  title: "Colis revenu : commande 211307283, Poste 99.12.345, retour vers nous annoncé le 16.12. Réexpédier ou rembourser ?",
  details: { parcelReturn: { key: "9912345", guidance: "via Galaxus" }, stockWord: "colis en route vers nous" },
  createdBy: "suivi-colis",
  createdAt: new Date("2026-12-16T10:00:00Z"),
  updatedAt: new Date("2026-12-16T10:00:00Z"),
  decision: null,
  decidedBy: null,
  decidedAt: null,
};

describe("an undelivered parcel has one task, not two", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    savTask.update.mockImplementation(async ({ data }: any) => ({ ...parcelRow, ...data }));
  });

  it("the warehouse scan completes the open « Colis revenu » task of the same return file", async () => {
    savTask.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(parcelRow);
    const row = await openReturnDecisionTask({
      channel: "GALAXUS_DIRECT",
      orderRef: "211307283",
      marketplaceReturnId: "file-1",
      details: { seenBy: "WAREHOUSE", productName: "Nike Pegasus 41", sizeLabel: "42", location: "A-01", warehouseUnitId: "u1" },
      by: "entrepot",
    });
    expect(savTask.create).not.toHaveBeenCalled();
    expect(savTask.update).toHaveBeenCalledTimes(1);
    expect(row.id).toBe("t-parcel");
    expect(row.kind).toBe("PARCEL_RETURNED");
    const details = savTask.update.mock.calls[0][0].data.details;
    expect(details.parcelReturn.key).toBe("9912345");
    expect(details.productName).toBe("Nike Pegasus 41");
    expect(row.title).toContain("Revenu à l'entrepôt : Nike Pegasus 41 42, A-01.");
    expect(row.title.endsWith("Réexpédier ou rembourser ?")).toBe(true);
  });

  it("an ordinary return still opens its own decision task", async () => {
    savTask.findFirst.mockResolvedValue(null);
    savTask.create.mockImplementation(async ({ data }: any) => ({ ...parcelRow, ...data, id: "t-new", status: "OPEN" }));
    const row = await openReturnDecisionTask({ channel: "SHOPIFY", orderRef: "8101", marketplaceReturnId: "file-2", details: { seenBy: "WAREHOUSE" }, by: "entrepot" });
    expect(savTask.create).toHaveBeenCalledTimes(1);
    expect(row.kind).toBe("RETURN_DECISION");
  });

  it("the SAV decision closes the « Colis revenu » task too", async () => {
    savTask.updateMany.mockResolvedValue({ count: 1 });
    await closeReturnTasksForFile("file-1", "réexpédié", "sav");
    expect(savTask.updateMany.mock.calls[0][0].where.kind).toEqual({ in: ["RETURN_DECISION", "PARCEL_RETURNED"] });
  });

  it("the title says the parcel is back, once", () => {
    const once = parcelTaskBackTitle(parcelRow.title, { productName: "Air Max", sizeLabel: "43", location: "B-02" });
    expect(parcelTaskBackTitle(once, { productName: "Air Max", sizeLabel: "43", location: "B-03" })).toBe(
      "Colis revenu : commande 211307283, Poste 99.12.345, retour vers nous annoncé le 16.12. Revenu à l'entrepôt : Air Max 43, B-03. Réexpédier ou rembourser ?",
    );
  });
});
