import { describe, expect, it } from "vitest";
import { groupSystemAlerts, latestRebuyVerdict } from "./opsTasks";

describe("latestRebuyVerdict", () => {
  it("matches old and new rebuy key formats and keeps the latest", () => {
    const last = new Map([
      ["shopify:1:rebuy:abcdefgh", { lineKey: "shopify:1:rebuy:abcdefgh", decidedAt: "2026-12-01T00:00:00Z", n: 1 }],
      ["shopify:1:rebuy:abcdefgh:01-OLD", { lineKey: "shopify:1:rebuy:abcdefgh:01-OLD", decidedAt: "2026-12-03T00:00:00Z", n: 2 }],
      ["shopify:1:rebuy:abcdefgh:03-NEW", { lineKey: "shopify:1:rebuy:abcdefgh:03-NEW", decidedAt: "2026-12-05T00:00:00Z", n: 3 }],
      ["shopify:1:rebuy:zzzzzzzz:03-NEW", { lineKey: "shopify:1:rebuy:zzzzzzzz:03-NEW", decidedAt: "2026-12-06T00:00:00Z", n: 4 }],
      ["shopify:12:rebuy:abcdefgh", { lineKey: "shopify:12:rebuy:abcdefgh", decidedAt: "2026-12-07T00:00:00Z", n: 5 }],
    ]);
    expect(latestRebuyVerdict(last, "shopify:1", "abcdefgh-1111-2222")?.n).toBe(3);
    expect(latestRebuyVerdict(last, "shopify:2", "abcdefgh-1111-2222")).toBeNull();
  });
});

describe("groupSystemAlerts", () => {
  const draft = (orderRef: string, type: "to_buy" | "buyer_refused", name: string, sell: number | null, age: number) =>
    ({
      type,
      reason: "never_tried",
      severity: "low",
      channel: "galaxus_wh",
      orderRef,
      lineKey: `galaxus:${orderRef}-${name}:0`,
      unitIndex: 0,
      lineId: "l",
      galaxusOrderId: orderRef,
      product: { name, variant: "", sku: "", size: "42", ean: "", hue: 1 },
      orderCreatedAt: "2026-12-01T00:00:00Z",
      ageHours: age,
      slaHours: 24,
      cause: `Jamais tenté depuis ${age} h`,
      explanation: "x.",
      suggestedAction: "Vérifier le buyer",
      actions: ["release"],
      ownerRole: "owner",
      numbers: { sellChf: sell, bestBuyChf: null, bestLane: null, gapPct: null, liveLanes: null, checkedAt: null },
      rank: 4,
      express: false,
      stockxOrderNumber: null,
      links: { dashboard: "/", shopifyAdmin: null },
    }) as Parameters<typeof groupSystemAlerts>[0][number];

  it("folds never-tried units of one order into one alert, leaves real tasks alone", () => {
    const out = groupSystemAlerts([
      draft("A", "to_buy", "UGG Tasman", 100, 30),
      draft("A", "to_buy", "UGG Mini", 120, 50),
      draft("A", "to_buy", "UGG Mini", 120, 40),
      draft("B", "to_buy", "Crocs", 70, 30),
      draft("A", "buyer_refused", "Nike", 90, 10),
    ]);
    expect(out).toHaveLength(3);
    const a = out.find((d) => d.type === "to_buy" && d.orderRef === "A")!;
    expect(a.cause).toBe("3 unités jamais tentées (50 h)");
    expect(a.numbers.sellChf).toBe(340);
    expect(a.ageHours).toBe(50);
    expect(a.actions).toEqual([]);
    expect(a.lineKey).toBe("galaxus_wh:A:order");
    expect(a.explanation).toContain("UGG Tasman 42, UGG Mini 42");
    expect(out.find((d) => d.orderRef === "B")?.lineKey).toBe("galaxus:B-Crocs:0");
  });
});
