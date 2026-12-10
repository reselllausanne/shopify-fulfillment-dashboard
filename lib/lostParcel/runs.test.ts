import { describe, expect, it } from "vitest";
import { describeLostParcelWatch, runSucceeded, type LostParcelRun } from "./runs";
import type { ScanSummary } from "./scan";

const now = new Date("2026-12-10T10:00:00Z");

const summary = (over: Partial<ScanSummary> = {}): ScanSummary => ({
  at: "2026-12-10T07:30:00.000Z",
  threshold: 3,
  windowDays: 21,
  dryRun: false,
  watched: 412,
  due: 300,
  handled: 2,
  overCap: 0,
  checked: 300,
  unreadable: 0,
  stuck: 0,
  opened: 0,
  refreshed: 0,
  closed: 0,
  pushed: 0,
  failures: {},
  firstError: null,
  stoppedEarly: false,
  warnings: [],
  ...over,
});

const run = (s: ScanSummary | null, at = "2026-12-10T07:30:00.000Z"): LostParcelRun => ({ at, success: s ? runSucceeded(s) : true, summary: s, error: s?.firstError ?? null });

describe("the watch in one sentence", () => {
  it("says when nothing ever ran", () => {
    expect(describeLostParcelWatch(null, now, 3)).toEqual({ tone: "slate", threshold: 3, text: expect.stringContaining("LOST_PARCEL_SCAN=1") });
  });

  it("says the parcels are watched and none is stuck", () => {
    expect(describeLostParcelWatch(run(summary()), now, 3)).toEqual({ tone: "green", threshold: 3, text: "Dernier contrôle le 10.12 à 08:30 : 300 colis suivis, aucun bloqué." });
    expect(describeLostParcelWatch(run(summary({ stuck: 2 })), now, 3).text).toContain("300 colis suivis, 2 bloqués");
  });

  it("says in red that La Poste answered for none of them, and why", () => {
    const w = describeLostParcelWatch(run(summary({ checked: 0, unreadable: 300, failures: { KEY_REJECTED: 12 }, stoppedEarly: true, firstError: "x : MailpieceKey decode failed" })), now, 3);
    expect(w.tone).toBe("red");
    expect(w.text).toContain("aucun des 300 colis à vérifier");
    expect(w.text).toContain("La Poste refuse le numéro de suivi");
    expect(w.text).toContain("ne sont pas surveillés");
  });

  it("says in amber how many La Poste did not answer for", () => {
    const w = describeLostParcelWatch(run(summary({ checked: 290, unreadable: 10, failures: { ERROR: 10 } })), now, 3);
    expect(w).toMatchObject({ tone: "amber" });
    expect(w.text).toContain("290 colis suivis, aucun bloqué ; 10 colis sans réponse de La Poste (API de suivi La Poste en erreur)");
  });

  it("says there was nothing to check", () => {
    expect(describeLostParcelWatch(run(summary({ due: 0, checked: 0, watched: 5 })), now, 3).text).toBe("Dernier contrôle le 10.12 à 08:30 : 5 colis partis sur 21 jours, aucun à vérifier.");
  });

  it("warns when the last pass is old, and keeps the threshold the pass used", () => {
    const w = describeLostParcelWatch(run(summary({ threshold: 2 }), "2026-12-04T07:30:00.000Z"), now, 3);
    expect(w.tone).toBe("amber");
    expect(w.threshold).toBe(2);
    expect(w.text).toContain("Aucun contrôle depuis plus de 3 jours");
  });

  it("calls a pass failed only when parcels were due and none was read", () => {
    expect(runSucceeded({ due: 10, checked: 0 })).toBe(false);
    expect(runSucceeded({ due: 10, checked: 1 })).toBe(true);
    expect(runSucceeded({ due: 0, checked: 0 })).toBe(true);
  });
});
