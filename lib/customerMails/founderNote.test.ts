import { describe, expect, it } from "vitest";
import { founderNoteConfig, pickFounderNoteCandidates, type FounderNoteOrder } from "@/lib/customerMails/founderNote";

const NOW = new Date("2026-12-22T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function order(over: Partial<FounderNoteOrder> = {}): FounderNoteOrder {
  return {
    name: "#8001",
    createdAt: hoursAgo(5),
    email: "Client@Example.ch",
    customerLocale: "de-CH",
    test: false,
    cancelledAt: null,
    financialStatus: "PAID",
    customer: { numberOfOrders: "1", firstName: "Lena" },
    ...over,
  };
}

describe("founder note: who gets it", () => {
  it("a first paid order, a few hours old, in the customer's language", () => {
    expect(pickFounderNoteCandidates([order()], NOW, 3)).toEqual([
      { email: "client@example.ch", firstName: "Lena", orderName: "#8001", lang: "de" },
    ]);
  });

  it("waits for the delay, and never reaches back past two days", () => {
    expect(pickFounderNoteCandidates([order({ createdAt: hoursAgo(1) })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ createdAt: hoursAgo(49) })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ createdAt: hoursAgo(47) })], NOW, 3)).toHaveLength(1);
  });

  it("only for a first order", () => {
    expect(pickFounderNoteCandidates([order({ customer: { numberOfOrders: "2", firstName: "Lena" } })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ customer: null })], NOW, 3)).toEqual([]);
  });

  it("never for a cancelled, unpaid or test order, or without an address", () => {
    expect(pickFounderNoteCandidates([order({ cancelledAt: hoursAgo(4) })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ financialStatus: "PENDING" })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ financialStatus: "REFUNDED" })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ test: true })], NOW, 3)).toEqual([]);
    expect(pickFounderNoteCandidates([order({ email: null })], NOW, 3)).toEqual([]);
  });

  it("one note per address, for the earliest order", () => {
    const got = pickFounderNoteCandidates(
      [order({ name: "#8002", createdAt: hoursAgo(4) }), order({ name: "#8001", createdAt: hoursAgo(6), email: "client@example.ch" })],
      NOW,
      3
    );
    expect(got.map((c) => c.orderName)).toEqual(["#8001"]);
  });

  it("falls back on the address when the order has no language", () => {
    expect(pickFounderNoteCandidates([order({ customerLocale: null, email: "a@web.de" })], NOW, 3)[0]?.lang).toBe("de");
  });
});

describe("founder note: switch", () => {
  it("is off unless switched on", () => {
    expect(founderNoteConfig({}).mode).toBe("off");
    expect(founderNoteConfig({ FOUNDER_NOTE: "dry" }).mode).toBe("dry");
    expect(founderNoteConfig({ FOUNDER_NOTE: "on" }).mode).toBe("on");
    expect(founderNoteConfig({ FOUNDER_NOTE: "yes please" }).mode).toBe("off");
  });

  it("keeps sane bounds", () => {
    expect(founderNoteConfig({ FOUNDER_NOTE_DELAY_HOURS: "0", FOUNDER_NOTE_MAX: "5000" })).toEqual({ mode: "off", delayHours: 3, max: 20 });
    expect(founderNoteConfig({ FOUNDER_NOTE_DELAY_HOURS: "6", FOUNDER_NOTE_MAX: "10" })).toMatchObject({ delayHours: 6, max: 10 });
  });
});
