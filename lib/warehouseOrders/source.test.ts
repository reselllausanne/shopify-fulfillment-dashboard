import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { fateFromStates } from "./source";

describe("what became of a line, from the states of its units", () => {
  it("has no answer while a unit is still ours to prepare, or only labelled", () => {
    expect(fateFromStates([])).toBeNull();
    expect(fateFromStates(["ORDERED"])).toBeNull();
    expect(fateFromStates(["CONFIRMED", "IN_STOCK"])).toBeNull();
    // A label is a parcel being prepared, not a departure.
    expect(fateFromStates(["LABELLED"])).toBeNull();
    expect(fateFromStates(["CONFIRMED", "LABELLED"])).toBeNull();
  });
  it("is shipped once every unit left or was cancelled, cancelled when none left", () => {
    expect(fateFromStates(["CONFIRMED"])?.fate).toBe("SHIPPED");
    expect(fateFromStates(["HANDED_OVER", "DELIVERED"])?.fate).toBe("SHIPPED");
    expect(fateFromStates(["CONFIRMED", "CANCELLED"])?.fate).toBe("SHIPPED");
    expect(fateFromStates(["CANCELLED", "CANCELLED"])?.fate).toBe("CANCELLED");
  });
});
