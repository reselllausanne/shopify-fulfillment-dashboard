import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { parcelReturnedGuidance, parcelReturnedTaskTitle } from "../parcelReturnedTask";

describe("parcel returned task words", () => {
  it("tells the person what to do, channel by channel", () => {
    expect(parcelReturnedGuidance("SHOPIFY")).toMatch(/fiche commande SAV/);
    expect(parcelReturnedGuidance("SHOPIFY")).toMatch(/\/scan/);
    expect(parcelReturnedGuidance("GALAXUS_DIRECT")).toMatch(/Galaxus/);
    expect(parcelReturnedGuidance("GALAXUS_DIRECT")).toMatch(/accord de Théo/);
    expect(parcelReturnedGuidance("DECATHLON")).toMatch(/Mirakl/);
    expect(parcelReturnedGuidance(null)).toMatch(/réexpédier/i);
  });
  it("one line for the list", () => {
    const title = parcelReturnedTaskTitle({ carrier: "Poste suisse", trackingNumber: "99.11.111111.11111111", returnedAt: "2026-12-15T08:00:00Z", carrierStatusText: "Retour à l'expéditeur" }, "#8101");
    expect(title).toBe("Colis revenu : commande #8101, Poste suisse 99.11.111111.11111111, retour vers nous annoncé le 15.12 (« Retour à l'expéditeur »). Réexpédier ou rembourser ?");
  });
});
