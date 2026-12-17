import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  QUICK_LOGIN_MAX_FAILURES,
  QUICK_LOGIN_WINDOW_MS,
  accessCodeMatches,
  clearQuickLoginFailures,
  clientIp,
  pickCanonicalPartner,
  quickLoginRetryAfter,
  recordQuickLoginFailure,
  resetQuickLoginThrottle,
  resolveAccessCode,
  throttleKey,
} from "./partnerQuickLogin";

describe("accessCodeMatches", () => {
  it("compares in constant time without throwing on different lengths", () => {
    expect(accessCodeMatches("abc-123", "abc-123")).toBe(true);
    expect(accessCodeMatches("abc-123", "abc-124")).toBe(false);
    expect(accessCodeMatches("abc-123", "abc-1234567890")).toBe(false);
    expect(accessCodeMatches("abc-123", "")).toBe(false);
    expect(accessCodeMatches("abc-123", null)).toBe(false);
  });
});

describe("resolveAccessCode", () => {
  const keys = ["PARTNER_ACCESS_CODE", "PARTNER_ACCESS_AB_C"];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
  });
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("returns null when nothing is configured", () => {
    expect(resolveAccessCode("ab-c")).toBeNull();
  });
  it("normalizes the key to the env name and prefers the per-partner code", () => {
    process.env.PARTNER_ACCESS_CODE = "global";
    expect(resolveAccessCode("ab-c")).toBe("global");
    process.env.PARTNER_ACCESS_AB_C = "mine";
    expect(resolveAccessCode("Ab-C")).toBe("mine");
  });
});

describe("pickCanonicalPartner", () => {
  it("prefers the upper-case key, else the first by key, else null", () => {
    expect(pickCanonicalPartner([])).toBeNull();
    expect(pickCanonicalPartner([{ key: "ner" }, { key: "NER" }])).toEqual({ key: "NER" });
    expect(pickCanonicalPartner([{ key: "scl" }, { key: "Scl" }])).toEqual({ key: "Scl" });
  });
  it("the upper-case row is canonical: a lower-case key typed exactly never wins over it", () => {
    const rows = [{ key: "XNT" }, { key: "xnt" }];
    expect(pickCanonicalPartner(rows, "xnt")).toEqual({ key: "XNT" });
    expect(pickCanonicalPartner(rows, "XNT")).toEqual({ key: "XNT" });
    expect(pickCanonicalPartner(rows, "Xnt")).toEqual({ key: "XNT" });
  });
  it("without an upper-case row, the exact typed key wins, else the first by key", () => {
    const rows = [{ key: "scl" }, { key: "Scl" }];
    expect(pickCanonicalPartner(rows, "scl")).toEqual({ key: "scl" });
    expect(pickCanonicalPartner(rows, "SCL")).toEqual({ key: "Scl" });
  });
});

describe("clientIp", () => {
  it("trusts X-Real-IP, then the last X-Forwarded-For hop (the one our proxy appended)", () => {
    expect(clientIp(new Headers({ "x-real-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" }))).toBe("1.2.3.4");
    expect(clientIp(new Headers({ "x-forwarded-for": "6.6.6.6, 1.2.3.4" }))).toBe("1.2.3.4");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});

describe("throttle", () => {
  beforeEach(() => resetQuickLoginThrottle());
  const key = throttleKey("1.2.3.4", "scl");

  it("blocks after the max failures and releases when the window is over", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < QUICK_LOGIN_MAX_FAILURES - 1; i += 1) recordQuickLoginFailure(key, t0 + i);
    expect(quickLoginRetryAfter(key, t0 + 10)).toBe(0);
    recordQuickLoginFailure(key, t0 + 10);
    expect(quickLoginRetryAfter(key, t0 + 20)).toBeGreaterThan(0);
    expect(quickLoginRetryAfter(key, t0 + QUICK_LOGIN_WINDOW_MS)).toBe(0);
  });

  it("is case-insensitive on the partner key and clearable", () => {
    for (let i = 0; i < QUICK_LOGIN_MAX_FAILURES; i += 1) recordQuickLoginFailure(throttleKey("1.2.3.4", "SCL"));
    expect(quickLoginRetryAfter(key)).toBeGreaterThan(0);
    clearQuickLoginFailures(key);
    expect(quickLoginRetryAfter(key)).toBe(0);
  });
});
