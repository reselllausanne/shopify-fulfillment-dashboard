import { describe, expect, it } from "vitest";
import { LOCATIONS, ONLINE_LOCATION } from "@/shopify/inventory/locationConfig";

describe("locationConfig ONLINE_LOCATION", () => {
  it("points at Chemin dropship / Website stock", () => {
    expect(ONLINE_LOCATION.id).toBe("gid://shopify/Location/72553660705");
    expect(ONLINE_LOCATION.name).toMatch(/Chemin/i);
  });

  it("has Chemin as the only online location", () => {
    expect(LOCATIONS.filter((l) => l.sourceType === "online").map((l) => l.id)).toEqual([ONLINE_LOCATION.id]);
  });
});
