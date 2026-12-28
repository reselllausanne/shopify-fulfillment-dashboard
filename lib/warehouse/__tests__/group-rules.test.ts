import { describe, expect, it } from "vitest";
import { groupRules } from "../pricing";

const rule = (itemId: string, mode: string, amount: string) => ({ itemId, mode, amount });

describe("groupRules", () => {
  it("puts together the rules with the same method and value only", () => {
    const g = groupRules([rule("a", "UNDERCUT_PCT", "30"), rule("b", "UNDERCUT_CHF", "30"), rule("c", "UNDERCUT_PCT", "30"), rule("d", "UNDERCUT_PCT", "10")]);
    expect(g.map((x) => x.map((r) => r.itemId))).toEqual([["a", "c"], ["b"], ["d"]]);
  });
  it("never computes more than the limit at once and loses no rule", () => {
    const g = groupRules(Array.from({ length: 701 }, (_, i) => rule(String(i), "UNDERCUT_PCT", "30")));
    expect(g.map((x) => x.length)).toEqual([300, 300, 101]);
    expect(new Set(g.flat().map((r) => r.itemId)).size).toBe(701);
  });
  it("gives nothing for no rule", () => expect(groupRules([])).toEqual([]));
});
