import { describe, expect, it } from "vitest";
import { canPromotePending, planProfileChange, profileIssue, profileStatusOf, validateProfileInput, type ProfileInput, type ProfileRow } from "../profile";

const now = new Date("2026-12-10T10:00:00Z");
const HOUR = 3_600_000;

const input = (over: Partial<ProfileInput> = {}): ProfileInput => ({
  accountHolder: "Sneakers SA",
  iban: "CH93 0076 2011 6238 5295 7",
  bic: null,
  addressLine1: "Rue du Lac 1",
  postalCode: "1003",
  city: "Lausanne",
  country: "ch",
  ...over,
});

const verifiedRow = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  iban: "CH9300762011623852957",
  accountHolder: "Sneakers SA",
  bic: null,
  addressLine1: "Rue du Lac 1",
  addressLine2: null,
  postalCode: "1003",
  city: "Lausanne",
  country: "CH",
  vatNumber: null,
  verifiedAt: new Date("2026-11-01T00:00:00Z"),
  pendingIban: null,
  pendingHolder: null,
  pendingBic: null,
  pendingSince: null,
  holdUntil: null,
  ...over,
});

describe("profile form validation", () => {
  it("normalises the IBAN and the country", () => {
    const { errors, clean } = validateProfileInput(input(), false);
    expect(errors).toEqual({});
    expect(clean.iban).toBe("CH9300762011623852957");
    expect(clean.country).toBe("CH");
  });

  it("explains each wrong field", () => {
    const { errors } = validateProfileInput(input({ accountHolder: " ", iban: "CH94 0076 2011 6238 5295 7", bic: "XX", addressLine1: "", postalCode: "", city: "", country: "Suisse" }), false);
    expect(Object.keys(errors).sort()).toEqual(["accountHolder", "addressLine1", "bic", "city", "country", "iban", "postalCode"]);
  });

  it("the IBAN is required the first time, optional afterwards (blank = keep)", () => {
    expect(validateProfileInput(input({ iban: "" }), false).errors.iban).toBeTruthy();
    expect(validateProfileInput(input({ iban: "" }), true).errors.iban).toBeUndefined();
  });
});

describe("IBAN change: first details, 48 h hold, validation", () => {
  it("first IBAN is stored unverified: nobody is paid before a person validates it", () => {
    const r = planProfileChange(null, input(), now);
    expect(r).toMatchObject({ ok: true, kind: "CREATED", alert: true });
    if (r.ok) {
      expect(r.set.iban).toBe("CH9300762011623852957");
      expect(r.set.holdUntil).toBeNull();
      expect(r.set.verifiedAt).toBeUndefined();
    }
  });

  it("a changed IBAN on verified details waits 48 h, the live IBAN stays untouched", () => {
    const r = planProfileChange(verifiedRow(), input({ iban: "DE89 3704 0044 0532 0130 00" }), now);
    expect(r).toMatchObject({ ok: true, kind: "CHANGE_HELD", alert: true });
    if (r.ok) {
      expect(r.set.pendingIban).toBe("DE89370400440532013000");
      expect(r.set.holdUntil?.getTime()).toBe(now.getTime() + 48 * HOUR);
      expect(r.set.iban).toBeUndefined();
    }
  });

  it("a changed account holder is held too", () => {
    const r = planProfileChange(verifiedRow(), input({ accountHolder: "Autre Nom SA", iban: "" }), now);
    expect(r).toMatchObject({ ok: true, kind: "CHANGE_HELD" });
    if (r.ok) expect(r.set.pendingIban).toBe("CH9300762011623852957");
  });

  it("an address or VAT number change saves at once, without hold or alert", () => {
    const r = planProfileChange(verifiedRow(), input({ city: "Genève", vatNumber: "CHE-123.456.789 TVA" }), now);
    expect(r).toMatchObject({ ok: true, kind: "DETAILS_ONLY", alert: false });
    if (r.ok) {
      expect(r.set.city).toBe("Genève");
      expect(r.set.holdUntil).toBeUndefined();
    }
  });

  it("an invalid IBAN changes nothing", () => {
    expect(planProfileChange(verifiedRow(), input({ iban: "CH00 0000" }), now)).toMatchObject({ ok: false });
  });

  it("promotion is refused during the hold and open after", () => {
    const row = { pendingIban: "DE89370400440532013000", holdUntil: new Date(now.getTime() + HOUR) };
    expect(canPromotePending(row, now)).toMatchObject({ ok: false });
    expect(canPromotePending(row, new Date(now.getTime() + 2 * HOUR))).toEqual({ ok: true });
    expect(canPromotePending({ pendingIban: null, holdUntil: null }, now)).toMatchObject({ ok: false });
  });
});

describe("status and payability", () => {
  it("names where the details stand", () => {
    expect(profileStatusOf(null, now)).toBe("NONE");
    expect(profileStatusOf({ verifiedAt: null, pendingIban: null, holdUntil: null }, now)).toBe("UNVERIFIED");
    expect(profileStatusOf({ verifiedAt: now, pendingIban: null, holdUntil: null }, now)).toBe("VERIFIED");
    expect(profileStatusOf({ verifiedAt: now, pendingIban: "X", holdUntil: new Date(now.getTime() + HOUR) }, now)).toBe("CHANGE_ON_HOLD");
    expect(profileStatusOf({ verifiedAt: now, pendingIban: "X", holdUntil: new Date(now.getTime() - HOUR) }, now)).toBe("CHANGE_TO_VALIDATE");
  });

  it("profileIssue returns null only for details that can be paid", () => {
    const ok = { iban: "CH9300762011623852957", accountHolder: "A", bic: null, verifiedAt: now, pendingIban: null, holdUntil: null };
    expect(profileIssue(ok, now)).toBeNull();
    expect(profileIssue(null, now)).toBe("NO_PROFILE");
    expect(profileIssue({ ...ok, verifiedAt: null }, now)).toBe("UNVERIFIED");
    expect(profileIssue({ ...ok, pendingIban: "X" }, now)).toBe("IBAN_PENDING");
    expect(profileIssue({ ...ok, holdUntil: new Date(now.getTime() + HOUR) }, now)).toBe("IBAN_HOLD");
  });
});
