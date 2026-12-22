import { describe, expect, it } from "vitest";
import { decideGtinAutoChannel } from "./gtinFallback";

describe("decideGtinAutoChannel: the oldest open order ships first", () => {
  it("passes through direct when only direct is open", () => {
    expect(decideGtinAutoChannel({ openDirect: 1, openWarehouse: 0, autoRowChannel: "galaxus_direct" })).toEqual({
      autoChannel: "galaxus_direct",
      requiresChannelChoice: false,
    });
  });

  it("ships the older Galaxus direct order when a newer warehouse order wants the same GTIN (no choice prompt)", () => {
    expect(decideGtinAutoChannel({ openDirect: 1, openWarehouse: 1, autoRowChannel: "galaxus_direct", oldestIsWarehouse: false })).toEqual({
      autoChannel: "galaxus_direct",
      requiresChannelChoice: false,
    });
  });

  it("puts the pair in the warehouse box when the warehouse order is the oldest", () => {
    expect(decideGtinAutoChannel({ openDirect: 1, openWarehouse: 1, autoRowChannel: "galaxus_direct", oldestIsWarehouse: true })).toEqual({
      autoChannel: null,
      requiresChannelChoice: false,
    });
  });

  it("ships shopify when it is the oldest, even with Galaxus direct + warehouse open", () => {
    expect(decideGtinAutoChannel({ openDirect: 2, openWarehouse: 1, autoRowChannel: "shopify", oldestIsWarehouse: false })).toEqual({
      autoChannel: "shopify",
      requiresChannelChoice: false,
    });
  });

  it("returns null channel when warehouse-only (packing handles it)", () => {
    expect(decideGtinAutoChannel({ openDirect: 0, openWarehouse: 2, autoRowChannel: null, oldestIsWarehouse: true })).toEqual({
      autoChannel: null,
      requiresChannelChoice: false,
    });
  });
});
