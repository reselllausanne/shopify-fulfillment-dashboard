import { describe, expect, it } from "vitest";
import { decideLiveBuyGuard, SUPERVISOR_ALIVE_MS, type LiveBuyGuardFacts } from "./liveBuyGuard";

const ok: LiveBuyGuardFacts = { halted: null, cardAlertActive: false, nightHalt: false, heartbeatAgeMs: null, force: false };

describe("decideLiveBuyGuard", () => {
  it("allows when nothing blocks", () => {
    expect(decideLiveBuyGuard(ok)).toEqual({ allowed: true });
    expect(decideLiveBuyGuard({ ...ok, heartbeatAgeMs: SUPERVISOR_ALIVE_MS + 1 })).toEqual({ allowed: true });
  });

  it("blocks on halt, card alert and night halt even with force", () => {
    expect(decideLiveBuyGuard({ ...ok, halted: "card declined", force: true })).toMatchObject({ allowed: false, code: "halted" });
    expect(decideLiveBuyGuard({ ...ok, cardAlertActive: true, force: true })).toMatchObject({ allowed: false, code: "card_alert" });
    expect(decideLiveBuyGuard({ ...ok, nightHalt: true, force: true })).toMatchObject({ allowed: false, code: "night_halt" });
  });

  it("blocks while the supervisor is alive unless forced", () => {
    expect(decideLiveBuyGuard({ ...ok, heartbeatAgeMs: 30_000 })).toMatchObject({ allowed: false, code: "buyer_running" });
    expect(decideLiveBuyGuard({ ...ok, heartbeatAgeMs: 30_000, force: true })).toEqual({ allowed: true });
  });

  it("blocks at the shared spend cap while the session runs, force or not", () => {
    expect(decideLiveBuyGuard({ ...ok, heartbeatAgeMs: 1000, spentChf: 11_700, spendCapChf: 11_700, force: true })).toMatchObject({ code: "spend_cap" });
    expect(decideLiveBuyGuard({ ...ok, heartbeatAgeMs: 1000, spentChf: 500, spendCapChf: 11_700, force: true })).toEqual({ allowed: true });
    // Stale status from a finished session must not block.
    expect(decideLiveBuyGuard({ ...ok, heartbeatAgeMs: SUPERVISOR_ALIVE_MS + 1, spentChf: 20_000, spendCapChf: 11_700 })).toEqual({ allowed: true });
  });

  it("reports halt before the running check", () => {
    expect(decideLiveBuyGuard({ ...ok, halted: "spend cap", heartbeatAgeMs: 1000 })).toMatchObject({ code: "halted" });
  });
});
