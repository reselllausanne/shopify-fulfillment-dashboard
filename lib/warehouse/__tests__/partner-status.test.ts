import { describe, expect, it } from "vitest";
import { UNIT_STATUS } from "@/app/partners/_lib/labels";
import { partnerStatusLabel, partnerUnitStatus, type PartnerUnitStatus } from "../partnerView";

/**
 * What a depositor reads next to a pair. A pair of an accepted depositor (partner active + agreement ACTIVE) with a
 * price is « En vente », without one « Prix à saisir »; held back (control, block, agreement) « Retenue »; and
 * « Stockage seul » / « En contrôle » are gone.
 */

const pair = (over: Partial<Parameters<typeof partnerUnitStatus>[0]> = {}) => ({
  presence: "PRESENT",
  qcState: "PASSED",
  saleState: "STORAGE_ONLY",
  outReason: null,
  accepted: true,
  priced: true,
  ...over,
});

describe("depositor-side status of a pair", () => {
  it("accepted depositor, controlled, priced: « En vente », whatever the per-pair sale state (no authorisation needed)", () => {
    for (const saleState of ["STORAGE_ONLY", "SALE_AUTHORIZED"]) {
      const status = partnerUnitStatus(pair({ saleState }));
      expect(status).toBe("SALE_AUTHORIZED");
      expect(partnerStatusLabel(status)).toBe("En vente");
    }
  });

  it("accepted depositor, controlled, no price yet: « Prix à saisir »", () => {
    for (const saleState of ["STORAGE_ONLY", "SALE_AUTHORIZED"]) {
      const status = partnerUnitStatus(pair({ saleState, priced: false }));
      expect(status).toBe("STORED");
      expect(partnerStatusLabel(status)).toBe("Prix à saisir");
    }
  });

  it("control pending or failed, sale blocked, agreement or partner not active: « Retenue », priced or not", () => {
    const held: Partial<Parameters<typeof partnerUnitStatus>[0]>[] = [
      { qcState: "PENDING" },
      { qcState: "QUARANTINE" },
      { saleState: "BLOCKED" },
      { accepted: false },
      { qcState: "PENDING", priced: false },
      { saleState: "BLOCKED", priced: false, accepted: false },
    ];
    for (const over of held) {
      const status = partnerUnitStatus(pair(over));
      expect(status, JSON.stringify(over)).toBe("BLOCKED");
      expect(partnerStatusLabel(status)).toBe("Retenue");
    }
  });

  it("where the pair is, not its sale terms, decides the other statuses", () => {
    expect(partnerUnitStatus(pair({ presence: "IN_TRANSIT" }))).toBe("IN_TRANSIT");
    expect(partnerUnitStatus(pair({ presence: "THIRD_PARTY", priced: false }))).toBe("IN_TRANSIT");
    expect(partnerUnitStatus(pair({ presence: "MISSING" }))).toBe("CHECKING");
    expect(partnerUnitStatus(pair({ presence: "OUT", outReason: "SOLD" }))).toBe("SOLD");
    expect(partnerUnitStatus(pair({ presence: "OUT", outReason: "LOST" }))).toBe("OUT");
    expect(partnerUnitStatus(pair({ presence: "OUT", qcState: "QUARANTINE" }))).toBe("OUT");
  });

  it("no wording says « stockage seul » or « En contrôle » any more, on the server or in the portal", () => {
    const statuses: PartnerUnitStatus[] = ["STORED", "SALE_AUTHORIZED", "BLOCKED", "IN_TRANSIT", "CHECKING", "SOLD", "OUT"];
    const words = statuses.flatMap((s) => [partnerStatusLabel(s), UNIT_STATUS[s].label, UNIT_STATUS[s].explain]).join(" | ");
    expect(words).not.toMatch(/stockage seul|en contrôle|autorisée à la vente|vente autorisée|stocké/i);
    expect(UNIT_STATUS).not.toHaveProperty("IN_CONTROL");
  });

  it("the portal's copy of the words is the server's", () => {
    for (const s of ["STORED", "SALE_AUTHORIZED", "BLOCKED", "IN_TRANSIT", "CHECKING", "SOLD", "OUT"] as PartnerUnitStatus[]) {
      // The portal keeps its own short words for the movement statuses; the three sale statuses must read the same.
      if (s === "STORED" || s === "SALE_AUTHORIZED" || s === "BLOCKED") expect(UNIT_STATUS[s].label).toBe(partnerStatusLabel(s));
    }
    expect(partnerStatusLabel("whatever")).toBe("Statut à préciser");
  });
});
