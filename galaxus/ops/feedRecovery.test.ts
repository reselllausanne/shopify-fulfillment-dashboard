import { describe, expect, it } from "vitest";
import { conflictingDataFeedScopes, recoveryTriggerSource } from "@/galaxus/ops/feedRecovery";

describe("recoveryTriggerSource", () => {
  it("keeps the dead run's source when it skips validation (snapshot path)", () => {
    expect(recoveryTriggerSource(["stx-refresh"])).toBe("stx-refresh");
    expect(recoveryTriggerSource(["inventory-sync"])).toBe("inventory-sync");
  });

  it("prefers a validation-skipping source over a heavy one", () => {
    expect(recoveryTriggerSource(["partner-sync", "stx-refresh"])).toBe("stx-refresh");
  });

  it("keeps a known heavy source rather than falling back to manual", () => {
    expect(recoveryTriggerSource(["partner-sync"])).toBe("partner-sync");
  });

  it("falls back to manual when nothing usable is known", () => {
    expect(recoveryTriggerSource([])).toBe("manual");
    expect(recoveryTriggerSource([null, "", "unknown", "manual"])).toBe("manual");
  });
});

describe("conflictingDataFeedScopes", () => {
  it("serialises stock, price, stock-price and full against each other", () => {
    expect(conflictingDataFeedScopes("stock-price")).toEqual(["stock", "price", "full"]);
    expect(conflictingDataFeedScopes("stock")).toEqual(["price", "stock-price", "full"]);
  });

  it("leaves master-specs out of the data-feed box", () => {
    expect(conflictingDataFeedScopes("master-specs")).toEqual([]);
  });
});
