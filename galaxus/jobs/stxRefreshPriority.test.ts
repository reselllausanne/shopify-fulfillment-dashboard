import { describe, expect, it } from "vitest";
import { mergeStxRefreshTargets } from "@/galaxus/jobs/stxRefreshPriority";

describe("mergeStxRefreshTargets", () => {
  it("puts overdue focus brands ahead of the stalest catalog rows", () => {
    const merged = mergeStxRefreshTargets(
      [
        { kickdbProductId: "ugg", urlKey: "ugg-ellis" },
        { kickdbProductId: "nb", urlKey: null },
      ],
      [
        { kickdbProductId: "old-1", urlKey: "old-1" },
        { kickdbProductId: "ugg", urlKey: "duplicate" },
        { kickdbProductId: "old-2", urlKey: "old-2" },
      ],
      3
    );
    expect(merged.map((row) => row.kickdbProductId)).toEqual(["ugg", "nb", "old-1"]);
    expect(merged[0]?.urlKey).toBe("ugg-ellis");
  });

  it("returns the stalest catalog when nothing is overdue", () => {
    expect(
      mergeStxRefreshTargets([], [{ kickdbProductId: "a", urlKey: "a" }], 10)
    ).toEqual([{ kickdbProductId: "a", urlKey: "a" }]);
  });
});
