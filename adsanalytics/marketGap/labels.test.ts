import { describe, expect, it } from "vitest";

import {
  chooseFreeCustomLabelIndex,
  isRoutingLabel,
  LISTING_TREE_SNAPSHOT_2026_12_10,
  planLabelWrites,
  type CustomLabelUsage,
  type LabelPlanOffer,
} from "@/adsanalytics/marketGap/labels";

// Measured 2026-12-10: live listing trees + feed fill rates of the eligible CH offers.
const FILL: Record<number, number> = { 0: 0.912, 1: 0.999, 2: 0.04, 3: 0.041, 4: 0.0005 };
const MEASURED: CustomLabelUsage[] = [0, 1, 2, 3, 4].map((index) => ({
  index,
  feedFillRate: FILL[index],
  enabledTreeValues: LISTING_TREE_SNAPSHOT_2026_12_10[index].enabled,
  pausedTreeValues: LISTING_TREE_SNAPSHOT_2026_12_10[index].paused,
}));
const RESERVED = { 3: "owned by explorer routing" };

describe("chooseFreeCustomLabelIndex", () => {
  it("picks custom_label_4 with the measured usage (0-2 feed + enabled trees, 3 routing)", () => {
    const choice = chooseFreeCustomLabelIndex(MEASURED, { reserved: RESERVED, maxFeedFillRate: 0.01, ownValues: ["mg_push"] });
    expect(choice.index).toBe(4);
    expect(choice.verdicts.filter((v) => v.usable).map((v) => v.index)).toEqual([4]);
    expect(choice.verdicts.find((v) => v.index === 1)?.why).toMatch(/enabled campaign listing trees/);
    expect(choice.verdicts.find((v) => v.index === 3)?.why).toBe("owned by explorer routing");
  });

  it("refuses an index an enabled tree filters on, a full one, or a paused-tree value collision", () => {
    const enabled4 = MEASURED.map((u) => (u.index === 4 ? { ...u, enabledTreeValues: ["ap"] } : u));
    expect(chooseFreeCustomLabelIndex(enabled4, { reserved: RESERVED, maxFeedFillRate: 0.01, ownValues: ["mg_push"] }).index).toBeNull();

    const full4 = MEASURED.map((u) => (u.index === 4 ? { ...u, feedFillRate: 0.2 } : u));
    expect(chooseFreeCustomLabelIndex(full4, { reserved: RESERVED, maxFeedFillRate: 0.01, ownValues: ["mg_push"] }).index).toBeNull();

    expect(chooseFreeCustomLabelIndex(MEASURED, { reserved: RESERVED, maxFeedFillRate: 0.01, ownValues: ["ap"] }).index).toBeNull();
  });

  it("prefers the emptiest usable index", () => {
    const usage: CustomLabelUsage[] = [
      { index: 2, feedFillRate: 0.004, enabledTreeValues: [], pausedTreeValues: [] },
      { index: 4, feedFillRate: 0.0005, enabledTreeValues: [], pausedTreeValues: [] },
    ];
    expect(chooseFreeCustomLabelIndex(usage, { reserved: {}, maxFeedFillRate: 0.01, ownValues: [] }).index).toBe(4);
  });
});

const OPTS = {
  holdIndex: 3,
  holdValue: "ads_excluded",
  pushIndex: 4,
  pushValue: "mg_push",
  protectedRoutingPrefixes: ["explorer_active", "long_tail_all"],
  priceCapChf: 3000,
  pushEnabled: true,
};

function offer(id: string, patch: Partial<LabelPlanOffer>): LabelPlanOffer {
  return {
    offerId: id,
    shopifyProductId: `p-${id}`,
    bucket: "NORMAL",
    kind: "lifestyle sneakers",
    priceChf: 200,
    currentLabel3: "",
    currentLabel4: "",
    ...patch,
  };
}

describe("planLabelWrites", () => {
  it("HOLD: writes only on an empty label 3; never touches labels set by others", () => {
    const plan = planLabelWrites(
      [
        offer("a", { bucket: "HOLD" }),
        offer("b", { bucket: "HOLD", currentLabel3: "ads_excluded" }),
        offer("c", { bucket: "HOLD", currentLabel3: "ads_excluded" }),
        offer("d", { bucket: "HOLD", currentLabel3: "explorer_active_nike" }),
        offer("e", { bucket: "HOLD", currentLabel3: "long_tail_all" }),
        offer("f", { bucket: "HOLD", currentLabel3: "something_else" }),
      ],
      [{ offerId: "c", labelIndex: 3, labelValue: "ads_excluded" }],
      OPTS
    );
    expect(plan.hold.set).toEqual(["a"]);
    expect(plan.hold.alreadyExcludedByOthers).toEqual(["b"]);
    expect(plan.hold.alreadyOurs).toEqual(["c"]);
    expect(plan.hold.conflicts).toEqual([
      { offerId: "d", label: "explorer_active_nike", routing: true },
      { offerId: "e", label: "long_tail_all", routing: true },
      { offerId: "f", label: "something_else", routing: false },
    ]);
  });

  it("HOLD undo: only our own ledger rows; keeps price-cap and explorer-kill exclusions", () => {
    const ledger = ["g", "h", "i", "j"].map((offerId) => ({ offerId, labelIndex: 3, labelValue: "ads_excluded" }));
    const plan = planLabelWrites(
      [
        offer("g", { bucket: "NORMAL", currentLabel3: "ads_excluded" }),
        offer("h", { bucket: "PUSH", currentLabel3: "ads_excluded", priceChf: 3200 }),
        offer("i", { bucket: "NORMAL", currentLabel3: "ads_excluded", shopifyProductId: "killed" }),
        offer("j", { bucket: "NORMAL", currentLabel3: "explorer_active" }),
        offer("k", { bucket: "NORMAL", currentLabel3: "ads_excluded" }),
      ],
      ledger,
      { ...OPTS, explorerKilledProducts: new Set(["killed"]) }
    );
    expect(plan.holdUndo.remove).toEqual(["g"]);
    expect(plan.holdUndo.keepPriceCap).toEqual(["h"]);
    expect(plan.holdUndo.keepExplorerKill).toEqual(["i"]);
    expect(plan.holdUndo.superseded).toEqual(["j"]);
    expect(plan.hold.set).toEqual([]);
  });

  it("PUSH marker: sneakers only, empty label 4 only, undone when no longer PUSH", () => {
    const plan = planLabelWrites(
      [
        offer("m", { bucket: "PUSH" }),
        offer("n", { bucket: "PUSH", kind: "apparel/accessories" }),
        offer("o", { bucket: "PUSH", currentLabel4: "puffer" }),
        offer("p", { bucket: "PUSH", currentLabel4: "mg_push" }),
        offer("q", { bucket: "NORMAL", currentLabel4: "mg_push" }),
      ],
      [
        { offerId: "p", labelIndex: 4, labelValue: "mg_push" },
        { offerId: "q", labelIndex: 4, labelValue: "mg_push" },
        { offerId: "gone", labelIndex: 3, labelValue: "ads_excluded" },
      ],
      OPTS
    );
    expect(plan.push.set).toEqual(["m"]);
    expect(plan.push.skippedNotSneaker).toBe(1);
    expect(plan.push.conflicts).toEqual([{ offerId: "o", label: "puffer" }]);
    expect(plan.push.alreadyOurs).toEqual(["p"]);
    expect(plan.pushUndo.remove).toEqual(["q"]);
    expect(plan.ledgerNotInUniverse).toBe(1);
  });

  it("PUSH disabled: no marker writes, but our old markers are undone", () => {
    const plan = planLabelWrites(
      [offer("r", { bucket: "PUSH" }), offer("s", { bucket: "PUSH", currentLabel4: "mg_push" })],
      [{ offerId: "s", labelIndex: 4, labelValue: "mg_push" }],
      { ...OPTS, pushEnabled: false }
    );
    expect(plan.push.set).toEqual([]);
    expect(plan.pushUndo.remove).toEqual(["s"]);
  });

  it("isRoutingLabel matches the explorer prefixes", () => {
    expect(isRoutingLabel("explorer_active_adidas", OPTS.protectedRoutingPrefixes)).toBe(true);
    expect(isRoutingLabel("ads_excluded", OPTS.protectedRoutingPrefixes)).toBe(false);
  });
});
