import { beforeEach, describe, expect, it } from "vitest";
import { GENERIC_LOGIN_ERROR, loginWithPassword } from "../login";
import { hashIp } from "../identity";
import { hashPassword } from "../passwords";
import { LOCKOUT_MS, LOCKOUT_THRESHOLD } from "../types";
import { FakeDb } from "./fakeDb";

const PASSWORD = "Sunny-Day-2026!";
const meta = (ip = "203.0.113.7") => ({ ip, userAgent: "vitest" });
const T0 = new Date("2026-12-10T10:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let db: FakeDb;
let partner: Record<string, any>;
let user: Record<string, any>;

beforeEach(async () => {
  db = new FakeDb();
  partner = db.addPartner("ACME");
  user = db.addUser(partner.id, "jane@acme.ch", { passwordHash: await hashPassword(PASSWORD), accountRole: "OWNER" });
});

const attempt = (email: string, password: string, ip = "203.0.113.7", now = T0) =>
  loginWithPassword(db.as(), { email, password, meta: meta(ip) }, now);

describe("loginWithPassword", () => {
  it("logs in with the right password and returns what the session needs", async () => {
    const res = await attempt("Jane@Acme.ch ", PASSWORD);
    expect(res).toMatchObject({ ok: true, partnerId: partner.id, partnerKey: "ACME", userId: user.id, userRole: "OWNER", sessionVersion: 0 });
    expect(user.lastLoginAt).toEqual(T0);
    expect(user.failedLoginCount).toBe(0);
  });

  it("answers the same generic 401 for unknown email, wrong password, invited and disabled users", async () => {
    db.addUser(partner.id, "invited@acme.ch", { status: "INVITED", passwordHash: "unusable$invited" });
    db.addUser(partner.id, "off@acme.ch", { status: "DISABLED", passwordHash: await hashPassword(PASSWORD) });
    const answers = [
      await attempt("nobody@acme.ch", PASSWORD, "198.51.100.1"),
      await attempt("jane@acme.ch", "not-the-password", "198.51.100.2"),
      await attempt("invited@acme.ch", "unusable$invited", "198.51.100.3"),
      await attempt("off@acme.ch", PASSWORD, "198.51.100.4"),
    ];
    for (const a of answers) expect(a).toEqual({ ok: false, status: 401, error: GENERIC_LOGIN_ERROR });
  });

  it("refuses a deactivated partner", async () => {
    partner.active = false;
    expect(await attempt("jane@acme.ch", PASSWORD)).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects an empty or malformed request with 400", async () => {
    expect(await attempt("", PASSWORD)).toMatchObject({ ok: false, status: 400 });
    expect(await attempt("not-an-email", PASSWORD)).toMatchObject({ ok: false, status: 400 });
    expect(await attempt("jane@acme.ch", "")).toMatchObject({ ok: false, status: 400 });
  });

  it("answers 429 after 5 failures for one email in 15 minutes, even from other addresses and for unknown emails", async () => {
    for (let i = 0; i < 5; i += 1) await attempt("jane@acme.ch", "bad-password-x", `198.51.100.${i}`, at(i));
    const blocked = await attempt("jane@acme.ch", PASSWORD, "198.51.100.99", at(6));
    expect(blocked).toMatchObject({ ok: false, status: 429 });
    expect((blocked as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(0);

    for (let i = 0; i < 5; i += 1) await attempt("ghost@acme.ch", "bad-password-x", `192.0.2.${i}`, at(i));
    expect(await attempt("ghost@acme.ch", "bad-password-x", "192.0.2.77", at(6))).toMatchObject({ ok: false, status: 429 });
  });

  it("lets the window pass: attempts work again after 15 minutes", async () => {
    for (let i = 0; i < 5; i += 1) await attempt("jane@acme.ch", "bad-password-x", `198.51.100.${i}`, at(i));
    expect(await attempt("jane@acme.ch", PASSWORD, "198.51.100.50", at(21))).toMatchObject({ ok: true });
  });

  it("answers 429 after 10 failures from one IP across different emails", async () => {
    for (let i = 0; i < 10; i += 1) await attempt(`user${i}@acme.ch`, "bad-password-x", "198.51.100.9", at(i % 5));
    expect(await attempt("jane@acme.ch", PASSWORD, "198.51.100.9", at(6))).toMatchObject({ ok: false, status: 429 });
    // another address is not affected
    expect(await attempt("jane@acme.ch", PASSWORD, "198.51.100.10", at(6))).toMatchObject({ ok: true });
  });

  it("locks the account after consecutive failures, even for the right password, until the lock ends", async () => {
    // Spread over time and addresses so the rate limit does not answer first: this tests the lockout counter.
    for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) await attempt("jane@acme.ch", "bad-password-x", `203.0.113.${i}`, at(i * 20));
    expect(user.lockedUntil).toBeTruthy();
    const during = at((LOCKOUT_THRESHOLD - 1) * 20 + 5);
    expect(await attempt("jane@acme.ch", PASSWORD, "203.0.113.200", during)).toEqual({ ok: false, status: 401, error: GENERIC_LOGIN_ERROR });
    const after = new Date((user.lockedUntil as Date).getTime() + 1000);
    expect(after.getTime() - (user.lockedUntil as Date).getTime()).toBeLessThan(LOCKOUT_MS);
    expect(await attempt("jane@acme.ch", PASSWORD, "203.0.113.201", after)).toMatchObject({ ok: true });
    expect(user.failedLoginCount).toBe(0);
    expect(user.lockedUntil).toBeNull();
  });

  it("resets the failure counter on success", async () => {
    await attempt("jane@acme.ch", "bad-password-x");
    await attempt("jane@acme.ch", "bad-password-x");
    expect(user.failedLoginCount).toBe(2);
    await attempt("jane@acme.ch", PASSWORD, "203.0.113.8", at(1));
    expect(user.failedLoginCount).toBe(0);
  });

  it("records an audit row per attempt with hashed IP and email, never the raw values", async () => {
    await attempt("jane@acme.ch", "bad-password-x");
    await attempt("jane@acme.ch", PASSWORD, "203.0.113.8", at(1));
    const rows = db.tables.partnerLoginAudit;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: "LOGIN", success: false, reason: "BAD_PASSWORD", userAgent: "vitest" });
    expect(rows[1]).toMatchObject({ kind: "LOGIN", success: true, reason: "OK" });
    expect(rows[0].ipHash).toBe(hashIp("203.0.113.7"));
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain("203.0.113.7");
    expect(dump).not.toContain("jane@acme.ch");
  });

  it("upgrades a legacy hash to scrypt after a successful login", async () => {
    user.passwordHash = `plain:${PASSWORD}`;
    expect(await attempt("jane@acme.ch", PASSWORD)).toMatchObject({ ok: true });
    expect(String(user.passwordHash).startsWith("scrypt$")).toBe(true);
    expect(await attempt("jane@acme.ch", PASSWORD, "203.0.113.8", at(1))).toMatchObject({ ok: true });
  });

  it("carries the current session version and the MEMBER role", async () => {
    user.sessionVersion = 4;
    user.accountRole = "MEMBER";
    expect(await attempt("jane@acme.ch", PASSWORD)).toMatchObject({ ok: true, sessionVersion: 4, userRole: "MEMBER" });
  });
});
