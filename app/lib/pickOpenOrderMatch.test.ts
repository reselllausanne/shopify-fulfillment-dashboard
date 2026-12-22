import { describe, expect, it } from "vitest";
import { pickOpenOrderMatch } from "./pickOpenOrderMatch";

const row = (id: string, at: string) => ({ shopifyOrderId: id, shopifyCreatedAt: new Date(at) });
const now = new Date("2026-12-18T12:00:00Z");

describe("pickOpenOrderMatch (one parcel, several orders)", () => {
  it("skips the orders already fulfilled and lands on the one that still waits", () => {
    const rows = [row("a", "2026-12-01T10:00:00Z"), row("b", "2026-12-02T10:00:00Z"), row("c", "2026-12-07T10:00:00Z")];
    expect(pickOpenOrderMatch(rows, new Set(["a", "b"]), now)?.shopifyOrderId).toBe("c");
  });

  it("serves the oldest open order first, whatever the order the rows come in", () => {
    const rows = [row("c", "2026-12-07T10:00:00Z"), row("b", "2026-12-02T10:00:00Z")];
    expect(pickOpenOrderMatch(rows, new Set(), now)?.shopifyOrderId).toBe("b");
  });

  it("when every order is closed, returns the first row so the caller can say why", () => {
    const rows = [row("a", "2026-12-01T10:00:00Z"), row("b", "2026-12-02T10:00:00Z")];
    expect(pickOpenOrderMatch(rows, new Set(["a", "b"]), now)?.shopifyOrderId).toBe("a");
  });

  it("ignores an order too old to be matched, and answers null with no row", () => {
    const rows = [row("old", "2025-01-01T10:00:00Z"), row("new", "2026-12-07T10:00:00Z")];
    expect(pickOpenOrderMatch(rows, new Set(), now)?.shopifyOrderId).toBe("new");
    expect(pickOpenOrderMatch([], new Set(), now)).toBeNull();
  });
});
