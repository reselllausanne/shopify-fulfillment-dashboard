import { describe, expect, it, vi } from "vitest";
import { autoPricesIntervalMs, isPartnerAutoPricesEnabled, runAutoPricesPass } from "../autoPricesLoop";
import { partnerChannelStatus } from "../channels";
import { partnerHidesSoldHistory } from "../dropshipping";

describe("partnerHidesSoldHistory", () => {
  it("hides XNT by default, follows the env list case-insensitively", () => {
    expect(partnerHidesSoldHistory("XNT", {} as NodeJS.ProcessEnv)).toBe(true);
    expect(partnerHidesSoldHistory("xnt", {} as NodeJS.ProcessEnv)).toBe(true);
    expect(partnerHidesSoldHistory("NER", {} as NodeJS.ProcessEnv)).toBe(false);
    expect(partnerHidesSoldHistory("NER", { PARTNER_HIDE_SOLD_HISTORY_KEYS: "ner, tony" } as NodeJS.ProcessEnv)).toBe(true);
    expect(partnerHidesSoldHistory("XNT", { PARTNER_HIDE_SOLD_HISTORY_KEYS: "" } as NodeJS.ProcessEnv)).toBe(false);
    expect(partnerHidesSoldHistory(null, {} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("partnerChannelStatus", () => {
  it("counts the published pairs only when the Galaxus mirror is live", () => {
    expect(partnerChannelStatus({} as NodeJS.ProcessEnv).countPublished).toBe(false);
    expect(partnerChannelStatus({ WAREHOUSE_GALAXUS_MIRROR: "1", WAREHOUSE_SHIP_LIVE: "1" } as NodeJS.ProcessEnv).countPublished).toBe(true);
    expect(partnerChannelStatus({ WAREHOUSE_GALAXUS_MIRROR: "shadow", WAREHOUSE_SHIP_LIVE: "1" } as NodeJS.ProcessEnv).countPublished).toBe(false);
  });
});

describe("what a depositor reads of each channel", () => {
  const active = (env: Record<string, string>) => partnerChannelStatus(env as unknown as NodeJS.ProcessEnv).channels.filter((c) => c.active).map((c) => c.id);
  it("follows the real switches: the shop is no longer « en préparation » once its mirror is live", () => {
    expect(active({})).toEqual([]);
    expect(active({ WAREHOUSE_SHIP_LIVE: "1", WAREHOUSE_GALAXUS_MIRROR: "live", WAREHOUSE_SHOPIFY_MIRROR: "live", WAREHOUSE_DECATHLON_MIRROR: "live" })).toEqual(["galaxus", "shop", "decathlon"]);
    expect(active({ WAREHOUSE_SHIP_LIVE: "1", WAREHOUSE_SHOPIFY_MIRROR: "shadow" })).toEqual([]);
  });
});

describe("auto prices loop", () => {
  it("is off unless PARTNER_AUTO_PRICES=1, interval 30 min by default and never under 5 min", () => {
    expect(isPartnerAutoPricesEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isPartnerAutoPricesEnabled({ PARTNER_AUTO_PRICES: "1" } as NodeJS.ProcessEnv)).toBe(true);
    expect(autoPricesIntervalMs({} as NodeJS.ProcessEnv)).toBe(30 * 60_000);
    expect(autoPricesIntervalMs({ PARTNER_AUTO_PRICES_INTERVAL_MS: "1000" } as NodeJS.ProcessEnv)).toBe(5 * 60_000);
  });

  it("refreshes every partner that has a rule; one failing partner does not stop the others", async () => {
    const db = { $queryRaw: async () => [{ partnerId: "pA" }, { partnerId: "pB" }, { partnerId: "pC" }] } as any;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refresh = vi.fn(async (_db: unknown, id: string) => {
      if (id === "pB") throw new Error("boom");
      return { changed: id === "pA" ? 2 : 1 };
    });
    const r = await runAutoPricesPass(db, refresh);
    expect(r).toEqual({ partners: 3, changed: 3, failed: ["pB"] });
    expect(refresh.mock.calls.map((c) => c[1])).toEqual(["pA", "pB", "pC"]);
    error.mockRestore();
  });
});
