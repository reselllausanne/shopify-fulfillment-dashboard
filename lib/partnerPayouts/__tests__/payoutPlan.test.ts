import { describe, expect, it } from "vitest";
import { COMMITTED_STATUSES, formatStatementNumber, nextPayoutStatus, planDraftPayouts, type PlanPartnerInput, type ProfileState } from "../payoutPlan";
import { periodStart } from "../schedule";

const IBAN = "CH93 0076 2011 6238 5295 7";
const asOf = new Date("2026-12-10T10:00:00Z"); // Thursday
const cutoff = asOf;
const verified: ProfileState = { iban: IBAN, accountHolder: "Sneakers SA", bic: null, verifiedAt: new Date("2026-11-01T00:00:00Z"), pendingIban: null, holdUntil: null };
const entry = (id: string, amountRappen: number, daysAgo = 20) => ({ id, amountRappen, availableAt: new Date(asOf.getTime() - daysAgo * 86_400_000) });

const partner = (over: Partial<PlanPartnerInput> = {}): PlanPartnerInput => ({
  partnerId: "pA",
  minPayoutRappen: 5000,
  payoutFrequency: "WEEKLY",
  profile: verified,
  entries: [entry("e1", 13500), entry("e2", -500)],
  lastPayoutAt: null,
  existingDraftId: null,
  ...over,
});

const run = (inputs: PlanPartnerInput[], opts = {}) => planDraftPayouts(inputs, cutoff, asOf, opts);

describe("payout run", () => {
  it("drafts a payout for a verified partner above the minimum, holding every eligible entry", () => {
    const r = run([partner()]);
    expect(r.drafts).toHaveLength(1);
    expect(r.drafts[0]).toMatchObject({ partnerId: "pA", amountRappen: 13000, entryIds: ["e1", "e2"], iban: "CH9300762011623852957", refreshDraftId: null });
    expect(r.skipped).toEqual([]);
  });

  it("keeps entries still inside the return window out of the payout", () => {
    const r = run([partner({ entries: [entry("e1", 13500), { id: "late", amountRappen: 99999, availableAt: new Date(asOf.getTime() + 86_400_000) }] })]);
    expect(r.drafts[0].entryIds).toEqual(["e1"]);
    expect(r.drafts[0].amountRappen).toBe(13500);
  });

  it("pays nothing below the minimum (CHF 50 by default), and says so", () => {
    const r = run([partner({ entries: [entry("e1", 4999)] })]);
    expect(r.drafts).toEqual([]);
    expect(r.skipped[0]).toMatchObject({ partnerId: "pA", reason: "BELOW_MINIMUM", amountRappen: 4999 });
    expect(run([partner({ entries: [entry("e1", 5000)] })]).drafts).toHaveLength(1); // exactly the minimum is paid
    expect(run([partner({ minPayoutRappen: null, entries: [entry("e1", 4999)] })]).skipped[0].reason).toBe("BELOW_MINIMUM"); // owner default
    expect(run([partner({ minPayoutRappen: 20000 })]).skipped[0].reason).toBe("BELOW_MINIMUM"); // stricter agreement
  });

  it("never pays a zero or negative balance (a return netted against the next payout)", () => {
    const r = run([partner({ minPayoutRappen: 0, entries: [entry("e1", 1000), entry("e2", -1500)] })]);
    expect(r.drafts).toEqual([]);
    expect(r.skipped[0].reason).toBe("BELOW_MINIMUM");
  });

  it("nothing eligible: no draft, and no noise in the skipped list", () => {
    const r = run([partner({ entries: [] })]);
    expect(r.drafts).toEqual([]);
    expect(r.skipped).toEqual([]);
  });

  describe("frequency", () => {
    const start = periodStart("WEEKLY", asOf);
    it("one payout per period: already paid this week -> not due", () => {
      const r = run([partner({ lastPayoutAt: new Date(start.getTime() + 3_600_000) })]);
      expect(r.drafts).toEqual([]);
      expect(r.skipped[0].reason).toBe("NOT_DUE");
    });
    it("paid last week -> due again", () => {
      expect(run([partner({ lastPayoutAt: new Date(start.getTime() - 3_600_000) })]).drafts).toHaveLength(1);
    });
    it("biweekly and monthly stay quiet for longer", () => {
      const aWeekAgo = new Date(asOf.getTime() - 7 * 86_400_000);
      const outcomes = (f: "WEEKLY" | "BIWEEKLY" | "MONTHLY") => run([partner({ payoutFrequency: f, lastPayoutAt: aWeekAgo })]).drafts.length;
      expect(outcomes("MONTHLY")).toBe(asOf.getUTCDate() >= 8 ? 0 : 1);
      const justNow = new Date(asOf.getTime() - 3_600_000);
      expect(run([partner({ payoutFrequency: "BIWEEKLY", lastPayoutAt: justNow })]).drafts).toEqual([]);
      expect(run([partner({ payoutFrequency: "MONTHLY", lastPayoutAt: justNow })]).drafts).toEqual([]);
    });
    it("a manual extra run can ignore the frequency", () => {
      const r = run([partner({ lastPayoutAt: new Date(start.getTime() + 3_600_000) })], { ignoreFrequency: true });
      expect(r.drafts).toHaveLength(1);
    });
    it("an agreement without frequency follows the owner default (every two weeks)", () => {
      expect(run([partner({ payoutFrequency: null, lastPayoutAt: new Date(asOf.getTime() - 3_600_000) })]).skipped[0].reason).toBe("NOT_DUE");
    });
  });

  describe("bank details", () => {
    it("no profile, or no IBAN", () => {
      expect(run([partner({ profile: null })]).skipped[0].reason).toBe("NO_PROFILE");
      expect(run([partner({ profile: { ...verified, iban: "" } })]).skipped[0].reason).toBe("NO_PROFILE");
    });
    it("not verified by a person yet", () => {
      expect(run([partner({ profile: { ...verified, verifiedAt: null } })]).skipped[0].reason).toBe("UNVERIFIED");
    });
    it("IBAN change on hold for 48 h blocks the payout, then it waits for validation", () => {
      const held = { ...verified, pendingIban: "DE89370400440532013000", holdUntil: new Date(asOf.getTime() + 3_600_000) };
      expect(run([partner({ profile: held })]).skipped[0].reason).toBe("IBAN_PENDING");
      const afterHold = { ...verified, pendingIban: null, holdUntil: new Date(asOf.getTime() + 3_600_000) };
      expect(run([partner({ profile: afterHold })]).skipped[0].reason).toBe("IBAN_HOLD");
      expect(run([partner({ profile: { ...afterHold, holdUntil: new Date(asOf.getTime() - 1) } })]).drafts).toHaveLength(1);
    });
    it("an invalid stored IBAN is never put in a file", () => {
      expect(run([partner({ profile: { ...verified, iban: "CH94 0076 2011 6238 5295 7" } })]).skipped[0].reason).toBe("IBAN_INVALID");
    });
  });

  describe("drafts that already exist", () => {
    it("are refreshed in place when still valid", () => {
      const r = run([partner({ existingDraftId: "d1" })]);
      expect(r.drafts[0].refreshDraftId).toBe("d1");
      expect(r.dropDraftIds).toEqual([]);
    });
    it("are dropped when they no longer hold (below minimum, hold, bank details)", () => {
      expect(run([partner({ existingDraftId: "d1", entries: [entry("e1", 1000)] })]).dropDraftIds).toEqual([{ id: "d1", reason: "BELOW_MINIMUM" }]);
      expect(run([partner({ existingDraftId: "d2", profile: null })]).dropDraftIds).toEqual([{ id: "d2", reason: "NO_PROFILE" }]);
      expect(run([partner({ existingDraftId: "d3", entries: [] })]).dropDraftIds).toEqual([{ id: "d3", reason: "NO_ELIGIBLE" }]);
    });
  });

  it("decides each partner on his own", () => {
    const r = run([partner({ partnerId: "pA" }), partner({ partnerId: "pB", profile: null }), partner({ partnerId: "pC", entries: [entry("c1", 7000)] })]);
    expect(r.drafts.map((d) => d.partnerId)).toEqual(["pA", "pC"]);
    expect(r.skipped.map((s) => [s.partnerId, s.reason])).toEqual([["pB", "NO_PROFILE"]]);
  });
});

describe("payout state machine", () => {
  it("DRAFT -> APPROVED -> SENT -> PAID", () => {
    expect(nextPayoutStatus("DRAFT", "APPROVE")).toBe("APPROVED");
    expect(nextPayoutStatus("APPROVED", "EXPORT")).toBe("SENT");
    expect(nextPayoutStatus("SENT", "MARK_PAID")).toBe("PAID");
  });
  it("a failed transfer returns the money; a failed or cancelled payout cannot be approved again", () => {
    expect(nextPayoutStatus("SENT", "MARK_FAILED")).toBe("FAILED");
    expect(nextPayoutStatus("FAILED", "APPROVE")).toBeNull();
    expect(nextPayoutStatus("CANCELLED", "APPROVE")).toBeNull();
  });
  it("refuses the jumps", () => {
    expect(nextPayoutStatus("DRAFT", "EXPORT")).toBeNull();
    expect(nextPayoutStatus("DRAFT", "MARK_PAID")).toBeNull();
    expect(nextPayoutStatus("PAID", "MARK_FAILED")).toBeNull();
    expect(nextPayoutStatus("PAID", "CANCEL")).toBeNull();
    expect(nextPayoutStatus("SENT", "CANCEL")).toBeNull();
  });
  it("exporting again a file already sent keeps SENT", () => {
    expect(nextPayoutStatus("SENT", "EXPORT")).toBe("SENT");
  });
  it("numbers statements 2026-000123", () => {
    expect(formatStatementNumber(2026, 123)).toBe("2026-000123");
    expect(formatStatementNumber(2027, 1)).toBe("2027-000001");
    expect(COMMITTED_STATUSES).toEqual(["APPROVED", "SENT", "PAID"]);
  });
});
