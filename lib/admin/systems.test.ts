import { describe, expect, it } from "vitest";
import { ago, judgeSystems, sortChecks, type SystemFacts } from "./systems";

const NOW = new Date("2026-12-21T14:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);
const hoursAgo = (n: number) => minutesAgo(n * 60);

function healthy(): SystemFacts {
  return {
    now: NOW,
    buyer: { on: true, halted: null, heartbeatAt: minutesAgo(2), spentChf: 1200, spendCapChf: 12000 },
    galaxusFeed: { at: minutesAgo(10), success: true },
    galaxusProductFileAt: hoursAgo(5),
    galaxusErrors: { lastOkAt: hoursAgo(1), lastTryAt: hoursAgo(1), error: null, products: 31201, day: "2026-12-21" },
    galaxusPortal: { lastOkAt: hoursAgo(9), error: null, sessionExpired: false },
    mirror: { lastOkAt: minutesAgo(3), lastRunAt: minutesAgo(3), lastError: null },
    catalog: { lastOkAt: minutesAgo(40), lastRunAt: minutesAgo(40), lastError: null },
    galaxusPrices: { lastOkAt: minutesAgo(30), lastRunAt: minutesAgo(30), lastError: null },
    decathlon: { lastOkAt: minutesAgo(4), lastError: null, offers: 290, pairs: 400, toLookAt: 0 },
    shopifyPrices: { lastDriftAt: minutesAgo(50), lastResult: "RESUME productErrors=0" },
    lastShopifyOrderAt: minutesAgo(30),
    lastGalaxusOrderAt: minutesAgo(45),
    tracking: { at: minutesAgo(70), success: true },
    shopifySync: { at: minutesAgo(5), success: true },
    dbMs: 40,
    alertsAt: minutesAgo(4),
  };
}

const byKey = (facts: SystemFacts) => Object.fromEntries(judgeSystems(facts).map((c) => [c.key, c]));

describe("ago", () => {
  it("speaks French and rounds", () => {
    expect(ago(null, NOW)).toBe("jamais");
    expect(ago(new Date(NOW.getTime() - 20_000), NOW)).toBe("à l'instant");
    expect(ago(minutesAgo(12), NOW)).toBe("il y a 12 min");
    expect(ago(hoursAgo(3), NOW)).toBe("il y a 3 h");
    expect(ago(hoursAgo(72), NOW)).toBe("il y a 3 j");
  });
});

describe("judgeSystems", () => {
  it("is all green when everything ran recently", () => {
    const checks = judgeSystems(healthy());
    expect(checks.length).toBe(15);
    expect(checks.filter((c) => c.tone !== "ok").map((c) => c.key)).toEqual([]);
    expect(checks.find((c) => c.key === "buyer")!.fact).toContain("dépensé 1200 CHF sur 12000 CHF");
    expect(checks.find((c) => c.key === "galaxusErrors")!.fact).toContain("produits refusés par Galaxus");
  });

  it("flags a halted buyer as bad and an off buyer as off", () => {
    expect(byKey({ ...healthy(), buyer: { on: true, halted: "card declined", heartbeatAt: minutesAgo(1), spentChf: null, spendCapChf: null } }).buyer).toMatchObject({ tone: "bad", fact: "arrêté : card declined" });
    expect(byKey({ ...healthy(), buyer: { on: false, halted: null, heartbeatAt: null, spentChf: null, spendCapChf: null } }).buyer.tone).toBe("off");
    expect(byKey({ ...healthy(), buyer: { on: true, halted: null, heartbeatAt: minutesAgo(25), spentChf: null, spendCapChf: null } }).buyer.tone).toBe("warn");
  });

  it("judges runs: failed is bad, stale is warn, missing is unknown", () => {
    expect(byKey({ ...healthy(), galaxusFeed: { at: minutesAgo(5), success: false, error: "SFTP down" } }).galaxusFeed).toMatchObject({ tone: "bad" });
    expect(byKey({ ...healthy(), galaxusFeed: { at: hoursAgo(5), success: true } }).galaxusFeed.tone).toBe("warn");
    expect(byKey({ ...healthy(), tracking: null }).tracking.tone).toBe("unknown");
  });

  it("knows when the error report and the portal were never read or expired", () => {
    expect(byKey({ ...healthy(), galaxusErrors: null }).galaxusErrors).toMatchObject({ tone: "off", fact: "jamais téléchargé" });
    expect(byKey({ ...healthy(), galaxusErrors: { lastOkAt: hoursAgo(50), lastTryAt: hoursAgo(1), error: "500", products: 31000, day: "2026-12-19" } }).galaxusErrors.tone).toBe("warn");
    expect(byKey({ ...healthy(), galaxusPortal: { lastOkAt: hoursAgo(2), error: null, sessionExpired: true } }).galaxusPortal.tone).toBe("bad");
  });

  it("follows Decathlon: off, failing, silent, something to look at", () => {
    expect(byKey(healthy()).decathlon.fact).toContain("290 articles, 400 paires en vente");
    expect(byKey({ ...healthy(), decathlon: null }).decathlon.tone).toBe("off");
    expect(byKey({ ...healthy(), decathlon: { lastOkAt: hoursAgo(2), lastError: "Mirakl 500", offers: 290, pairs: 400, toLookAt: 0 } }).decathlon.tone).toBe("bad");
    expect(byKey({ ...healthy(), decathlon: { lastOkAt: minutesAgo(45), lastError: null, offers: 290, pairs: 400, toLookAt: 0 } }).decathlon.tone).toBe("warn");
    expect(byKey({ ...healthy(), decathlon: { lastOkAt: minutesAgo(4), lastError: null, offers: 290, pairs: 400, toLookAt: 2 } }).decathlon).toMatchObject({ tone: "warn", href: "/decathlon" });
  });

  it("worries when no order arrived for half a day", () => {
    expect(byKey({ ...healthy(), lastGalaxusOrderAt: hoursAgo(13) }).orders.tone).toBe("warn");
    expect(byKey({ ...healthy(), lastShopifyOrderAt: hoursAgo(30) }).orders.tone).toBe("bad");
    expect(byKey({ ...healthy(), lastShopifyOrderAt: null }).orders.fact).toContain("Shopify jamais");
  });

  it("reads the Shopify feed's product errors and the mirror's error", () => {
    expect(byKey({ ...healthy(), shopifyPrices: { lastDriftAt: minutesAgo(30), lastResult: "x productErrors=17 y" } }).shopifyPrices.fact).toContain("17 produits en erreur");
    expect(byKey({ ...healthy(), shopifyPrices: { lastDriftAt: hoursAgo(30), lastResult: null } }).shopifyPrices.tone).toBe("bad");
    expect(byKey({ ...healthy(), mirror: { lastOkAt: hoursAgo(2), lastRunAt: minutesAgo(1), lastError: "timeout" } }).mirror.tone).toBe("bad");
    expect(byKey({ ...healthy(), catalog: null }).catalog.tone).toBe("off");
    expect(byKey({ ...healthy(), catalog: { lastOkAt: null, lastRunAt: minutesAgo(1), lastError: "statement timeout" } }).catalog).toMatchObject({ tone: "bad" });
  });

  it("treats a silent database and missing alerts loop distinctly", () => {
    expect(byKey({ ...healthy(), dbMs: null }).database.tone).toBe("bad");
    expect(byKey({ ...healthy(), dbMs: 1500 }).database.tone).toBe("warn");
    expect(byKey({ ...healthy(), alertsAt: "missing" }).alerts.tone).toBe("off");
    expect(byKey({ ...healthy(), alertsAt: hoursAgo(2) }).alerts.tone).toBe("warn");
  });
});

describe("sortChecks", () => {
  it("puts bad first, then warn, unknown, off, ok, keeping the original order within a tone", () => {
    const sorted = sortChecks(judgeSystems({ ...healthy(), dbMs: null, galaxusFeed: { at: hoursAgo(9), success: true }, catalog: null }));
    expect(sorted.slice(0, 3).map((c) => [c.key, c.tone])).toEqual([
      ["database", "bad"],
      ["galaxusFeed", "warn"],
      ["catalog", "off"],
    ]);
    expect(sorted.at(-1)!.tone).toBe("ok");
  });
});
