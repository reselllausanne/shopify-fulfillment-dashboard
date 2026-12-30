import { describe, expect, it } from "vitest";
import { businessDaysBetween, decideLine, gapPct, type LineFacts, type LastVerdict } from "./lineTaskState";

const H = 3_600_000;
const NOW = Date.parse("2026-12-07T18:00:00+01:00");

function verdict(p: Partial<LastVerdict>): LastVerdict {
  return {
    status: "too_expensive",
    reason: "margin",
    detail: null,
    source: "live_gate",
    decidedAt: NOW - 30 * 60_000,
    sellChf: 143,
    liveLanes: { STANDARD: 188.2, EXPRESS: 241.5 },
    cheapestChf: 188.2,
    chosenLane: null,
    stockxOrderNumber: null,
    ...p,
  };
}

function facts(p: Partial<LineFacts>): LineFacts {
  return {
    channel: "shopify",
    lineKey: "shopify:1",
    express: false,
    orderCreatedAt: NOW - 3 * 24 * H,
    sellChf: 143,
    lastVerdict: null,
    rebuyVerdict: null,
    link: null,
    shipped: false,
    servedElsewhere: false,
    warehouseInQueue: false,
    ...p,
  };
}

describe("decideLine", () => {
  it("shipped and served-elsewhere lines are closed, whatever the buyer said", () => {
    expect(decideLine(facts({ shipped: true, lastVerdict: verdict({}) }), NOW)).toEqual({ state: "shipped", task: null });
    expect(decideLine(facts({ servedElsewhere: true, lastVerdict: verdict({ status: "no_sellers" }) }), NOW).task).toBeNull();
  });

  it("too_expensive with live buy above sale = underwater, SAV, urgent, with the numbers", () => {
    const d = decideLine(facts({ lastVerdict: verdict({}) }), NOW);
    expect(d.state).toBe("blocked");
    expect(d.task?.type).toBe("underwater");
    expect(d.task?.ownerRole).toBe("sav");
    expect(d.task?.severity).toBe("urgent");
    expect(d.task?.numbers).toMatchObject({ sellChf: 143, bestBuyChf: 188.2, bestLane: "STANDARD", gapPct: -31.6 });
    expect(d.task?.cause).toContain("vente 143 CHF");
    expect(d.task?.cause).toContain("188 CHF (standard)");
  });

  it("too_expensive but still above cost = buyer_refused; loss > 10 % goes to the owner", () => {
    const small = decideLine(facts({ sellChf: 200, lastVerdict: verdict({ sellChf: 200, liveLanes: { STANDARD: 190 } }) }), NOW);
    expect(small.task?.type).toBe("buyer_refused");
    expect(small.task?.ownerRole).toBe("sav");
    expect(small.task?.actions[0]).toBe("accept_cap");
    const loss = decideLine(facts({ sellChf: 200, lastVerdict: verdict({ sellChf: 200, liveLanes: { STANDARD: 199 } }) }), NOW);
    expect(loss.task?.numbers.gapPct).toBe(0.5);
    expect(loss.task?.ownerRole).toBe("sav");
  });

  it("no_sellers is a wait first, then unbuyable after 48 h", () => {
    const fresh = decideLine(facts({ orderCreatedAt: NOW - 5 * H, lastVerdict: verdict({ status: "no_sellers", reason: "oos_no_ask", liveLanes: {} }) }), NOW);
    expect(fresh.task?.type).toBe("buyer_refused");
    expect(fresh.task?.suggestedAction).toContain("Attendre");
    const old = decideLine(facts({ lastVerdict: verdict({ status: "no_sellers", reason: "oos_no_ask", liveLanes: {}, decidedAt: NOW - 50 * H }) }), NOW);
    expect(old.task?.type).toBe("unbuyable");
    expect(old.task?.ownerRole).toBe("sav");
  });

  it("an article StockX does not sell in Switzerland never says to wait", () => {
    const d = decideLine(facts({ orderCreatedAt: NOW - 5 * H, lastVerdict: verdict({ status: "no_sellers", reason: "oos_no_ask", detail: "region refused: StockX does not sell this item in Switzerland", liveLanes: {} }) }), NOW);
    expect(d.task?.type).toBe("buyer_refused");
    expect(d.task?.cause).toContain("ne vend pas cet article en Suisse");
    expect(d.task?.suggestedAction).toBe("Voir avec le client");
  });

  it("an article bought by hand (abroad, or an exchange cheaper elsewhere) asks to link the purchase, never to start the buyer again", () => {
    for (const reason of ["abroad_by_hand", "exchange_by_hand"]) {
      const d = decideLine(facts({ lastVerdict: verdict({ status: "needs_review", reason, source: "queue_skip", liveLanes: null }) }), NOW);
      expect(d.task).toMatchObject({ suggestedAction: "Lier un achat manuel", actions: ["link_manual", "hold"] });
      expect(d.task?.cause).toMatch(/à la main/);
    }
  });

  it("queue skips (no_slug / no_size / non_stockx) become visible tasks", () => {
    const slug = decideLine(facts({ lastVerdict: verdict({ status: "needs_review", reason: "no_slug", source: "queue_skip", liveLanes: null }) }), NOW);
    expect(slug.task?.type).toBe("buyer_refused");
    expect(slug.task?.cause).toContain("introuvable sur StockX");
    expect(slug.task?.actions).toContain("link_manual");
    const nb = decideLine(facts({ lastVerdict: verdict({ status: "not_stockx", reason: "non_stockx", source: "queue_skip", liveLanes: null }) }), NOW);
    expect(nb.task?.type).toBe("unbuyable");
  });

  it("possible paid-but-unlinked buys go to the owner, urgent, never 'release' first", () => {
    const d = decideLine(facts({ lastVerdict: verdict({ status: "needs_review", reason: "inflight_possible_buy", liveLanes: null }) }), NOW);
    expect(d.task?.ownerRole).toBe("owner");
    expect(d.task?.severity).toBe("urgent");
    expect(d.task?.actions[0]).toBe("link_manual");
  });

  it("bought / done verdicts and live links close the line", () => {
    expect(decideLine(facts({ lastVerdict: verdict({ status: "bought" }) }), NOW)).toEqual({ state: "bought", task: null });
    const linked = decideLine(
      facts({ link: { stockxOrderNumber: "01-1", status: "ORDERED", purchasedAt: NOW - 10 * H, awb: null, etaEnd: NOW + 3 * 24 * H, checkoutType: "STANDARD", cancelled: false } }),
      NOW
    );
    expect(linked).toEqual({ state: "bought", task: null });
  });

  it("cancelled StockX buy: pending rebuy is normal, refused rebuy is urgent with the reason", () => {
    const link = { stockxOrderNumber: "01-9", status: "CANCELLED", purchasedAt: NOW - 2 * 24 * H, awb: null, etaEnd: null, checkoutType: null, cancelled: true };
    const pending = decideLine(facts({ link }), NOW);
    expect(pending.task?.type).toBe("buy_cancelled");
    expect(pending.task?.reason).toBe("rebuy_pending");
    expect(pending.task?.severity).toBe("normal");
    const refused = decideLine(
      facts({ link, rebuyVerdict: verdict({ status: "needs_review", reason: "rebuy_window", source: "rebuy_sweep", liveLanes: null }) }),
      NOW
    );
    expect(refused.task?.reason).toBe("rebuy_window");
    expect(refused.task?.severity).toBe("urgent");
    expect(refused.task?.suggestedAction).toBe("Voir avec le client");
    const tooExp = decideLine(facts({ link, rebuyVerdict: verdict({ status: "too_expensive", reason: "rebuy_too_expensive", source: "rebuy_sweep" }) }), NOW);
    expect(tooExp.task?.explanation).toContain("188 CHF");
    expect(tooExp.task?.actions).toContain("release");
  });

  it("never tried: quiet while young, then a system alert for the owner (2 h express, 24 h else)", () => {
    expect(decideLine(facts({ orderCreatedAt: NOW - 10 * H }), NOW)).toEqual({ state: "to_buy", task: null });
    const std = decideLine(facts({ orderCreatedAt: NOW - 30 * H }), NOW);
    expect(std.task?.type).toBe("to_buy");
    expect(std.task?.ownerRole).toBe("owner");
    expect(std.task?.severity).toBe("low");
    const exp = decideLine(facts({ express: true, orderCreatedAt: NOW - 3 * H }), NOW);
    expect(exp.task?.type).toBe("to_buy");
    expect(exp.task?.severity).toBe("urgent");
  });

  it("warehouse lines out of the queue say so", () => {
    const d = decideLine(facts({ channel: "galaxus_wh", lineKey: "galaxus:l1:0", orderCreatedAt: NOW - 5 * 24 * H }), NOW);
    expect(d.task?.reason).toBe("warehouse_out_of_queue");
    expect(d.task?.rank).toBe(4);
    const inQueue = decideLine(facts({ channel: "galaxus_wh", lineKey: "galaxus:l1:0", orderCreatedAt: NOW - 5 * 24 * H, warehouseInQueue: true }), NOW);
    expect(inQueue.task?.reason).toBe("never_tried");
  });

  it("held lines wait for a human release", () => {
    const d = decideLine(facts({ lastVerdict: verdict({ status: "held", reason: "manual_hold:GOAT", detail: "manual_hold:GOAT", liveLanes: null }) }), NOW);
    expect(d.task?.type).toBe("held");
    expect(d.task?.cause).toContain("GOAT");
    expect(d.task?.actions[0]).toBe("release");
  });

  it("bought with no tracking after 72 h → logistics; ETA passed → SAV delayed", () => {
    const base = { stockxOrderNumber: "01-2", status: "ORDERED", awb: null, checkoutType: "STANDARD", cancelled: false };
    const young = decideLine(facts({ link: { ...base, purchasedAt: NOW - 60 * H, etaEnd: NOW + 5 * 24 * H } }), NOW);
    expect(young.task).toBeNull();
    const noAwb = decideLine(facts({ link: { ...base, purchasedAt: NOW - 80 * H, etaEnd: NOW + 5 * 24 * H } }), NOW);
    expect(noAwb.task?.type).toBe("missing_tracking");
    expect(noAwb.task?.ownerRole).toBe("logistics");
    const late = decideLine(facts({ link: { ...base, awb: "99.00", purchasedAt: NOW - 10 * 24 * H, etaEnd: NOW - 4 * 24 * H } }), NOW);
    expect(late.task?.type).toBe("delayed");
    expect(late.task?.severity).toBe("urgent");
    expect(late.task?.rank).toBe(5);
    // ETA passed a month ago = stale StockX status, nobody can act on it: no task.
    const stale = decideLine(facts({ link: { ...base, awb: "99.00", purchasedAt: NOW - 40 * 24 * H, etaEnd: NOW - 30 * 24 * H } }), NOW);
    expect(stale).toEqual({ state: "in_transit", task: null });
  });

  it("express buy promised in more than 5 business days is delayed, standard is not", () => {
    const purchasedAt = Date.parse("2026-12-01T10:00:00Z");
    const etaEnd = Date.parse("2026-12-11T10:00:00Z");
    const now = Date.parse("2026-12-02T10:00:00Z");
    const exp = decideLine(facts({ link: { stockxOrderNumber: "01-3", status: "ORDERED", purchasedAt, awb: null, etaEnd, checkoutType: "EXPRESS", cancelled: false } }), now);
    expect(exp.task?.type).toBe("delayed");
    expect(exp.task?.reason).toBe("express_slow_eta");
    const std = decideLine(facts({ link: { stockxOrderNumber: "01-3", status: "ORDERED", purchasedAt, awb: null, etaEnd, checkoutType: "STANDARD", cancelled: false } }), now);
    expect(std.task).toBeNull();
  });

  it("transient retry/parked verdicts stay quiet for 3 h, then surface", () => {
    const quiet = decideLine(facts({ lastVerdict: verdict({ status: "retry", reason: "page_timeout", decidedAt: NOW - H, liveLanes: null }) }), NOW);
    expect(quiet.task).toBeNull();
    const loud = decideLine(facts({ lastVerdict: verdict({ status: "parked", reason: "max_attempts:page", decidedAt: NOW - 4 * H, liveLanes: null }) }), NOW);
    expect(loud.task?.type).toBe("buyer_refused");
    expect(loud.task?.cause).toContain("échecs de page");
  });

  it("queue order: Shopify express 1, Shopify 2, Galaxus DD 3, warehouse 4, tracking/delay 5", () => {
    const v = verdict({});
    expect(decideLine(facts({ express: true, lastVerdict: v }), NOW).task?.rank).toBe(1);
    expect(decideLine(facts({ lastVerdict: v }), NOW).task?.rank).toBe(2);
    expect(decideLine(facts({ channel: "galaxus_dd", lastVerdict: v }), NOW).task?.rank).toBe(3);
    expect(decideLine(facts({ channel: "galaxus_wh", lastVerdict: v }), NOW).task?.rank).toBe(4);
  });
});

describe("helpers", () => {
  it("gapPct", () => {
    expect(gapPct(143, 188.2)).toBe(-31.6);
    expect(gapPct(200, 150)).toBe(25);
    expect(gapPct(0, 1)).toBeNull();
  });
  it("businessDaysBetween skips weekends", () => {
    // Mon 2026-12-07 → Mon 2026-12-14 = 5 business days
    expect(businessDaysBetween(Date.parse("2026-12-07T10:00:00Z"), Date.parse("2026-12-14T10:00:00Z"))).toBe(5);
    expect(businessDaysBetween(Date.parse("2026-12-11T10:00:00Z"), Date.parse("2026-12-14T10:00:00Z"))).toBe(1);
  });
});
