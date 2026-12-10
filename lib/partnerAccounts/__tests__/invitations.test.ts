import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "../identity";
import { inviteUser, previewToken, requestPasswordReset, setPasswordWithToken } from "../invitations";
import { loginWithPassword } from "../login";
import { invalidateSessionCache, verifyUserSession } from "../sessionCheck";
import { INVITE_TTL_MS, RESET_TTL_MS } from "../types";
import { FakeDb } from "./fakeDb";

const T0 = new Date("2026-12-10T10:00:00Z");
const after = (ms: number) => new Date(T0.getTime() + ms);
const meta = (ip = "203.0.113.7") => ({ ip, userAgent: "vitest" });
const GOOD = "Sunny-Day-2026!";

let db: FakeDb;
let partner: Record<string, any>;
const sent: { to: string; subject: string; textBody: string }[] = [];
const mailer = { sendRawEmail: vi.fn(async (input: any) => (sent.push(input), { ok: true as const, provider: "test", to: input.to })) };
const unconfiguredMailer = { sendRawEmail: vi.fn(async (input: any) => ({ ok: false as const, provider: "postmark", to: input.to, skipped: true, error: "not configured" })) };

/** The raw token of the mail that was just "sent". */
const tokenFromMail = (index = -1): string => {
  const body = sent.at(index)!.textBody;
  return decodeURIComponent(/token=([^\s]+)/.exec(body)![1]);
};

beforeEach(() => {
  db = new FakeDb();
  partner = db.addPartner("ACME", { name: "Acme SA" });
  sent.length = 0;
  mailer.sendRawEmail.mockClear();
  unconfiguredMailer.sendRawEmail.mockClear();
  process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
  invalidateSessionCache();
});

afterEach(() => {
  delete process.env.PARTNER_PORTAL_BASE_URL;
});

const invite = (email = "new@acme.ch", extra: Record<string, unknown> = {}) =>
  inviteUser(db.as(), { partnerId: partner.id, email, name: "Nina", role: "OWNER", inviter: { kind: "staff", label: "staff:admin" }, ...extra } as any, { now: T0, mailer });

describe("invitations", () => {
  it("creates an INVITED user, stores only the hash of the token and mails a 72 h link", async () => {
    const res = await invite();
    expect(res.delivery.sent).toBe(true);
    expect(res.link).toBeNull();
    expect(res.user).toMatchObject({ email: "new@acme.ch", accountRole: "OWNER", status: "INVITED" });
    const raw = tokenFromMail();
    expect(sent[0].textBody).toContain("https://portal.example.ch/partners/set-password?token=");
    const [stored] = db.tables.partnerAuthToken;
    expect(stored.tokenHash).toBe(hashToken(raw));
    expect(JSON.stringify(db.tables.partnerAuthToken)).not.toContain(raw);
    expect(stored.expiresAt.getTime() - T0.getTime()).toBe(INVITE_TTL_MS);
    expect(db.tables.partnerUser[0].passwordHash).toBe("unusable$invited");
  });

  it("returns the link to the caller when no mailer is configured, so the invitation still works", async () => {
    const res = await inviteUser(
      db.as(),
      { partnerId: partner.id, email: "new@acme.ch", role: "OWNER", inviter: { kind: "staff", label: "staff:admin" } },
      { now: T0, mailer: unconfiguredMailer }
    );
    expect(res.delivery).toEqual({ sent: false, reason: "MAIL_NOT_CONFIGURED" });
    expect(res.link).toMatch(/^https:\/\/portal\.example\.ch\/partners\/set-password\?token=/);
    const raw = decodeURIComponent(res.link!.split("token=")[1]);
    const done = await setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta() }, after(1000));
    expect(done.email).toBe("new@acme.ch");
  });

  it("accepts the link once: the user becomes ACTIVE and can log in; the second use fails", async () => {
    await invite();
    const raw = tokenFromMail();
    await setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta() }, after(60_000));
    expect(db.tables.partnerUser[0]).toMatchObject({ status: "ACTIVE", sessionVersion: 1 });
    expect(await loginWithPassword(db.as(), { email: "new@acme.ch", password: GOOD, meta: meta() }, after(120_000))).toMatchObject({ ok: true, sessionVersion: 1 });
    await expect(setPasswordWithToken(db.as(), { token: raw, password: "Another-Good-Pass-9", meta: meta() }, after(180_000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
  });

  it("refuses an expired invitation (72 h) and accepts it just before", async () => {
    await invite();
    const raw = tokenFromMail();
    await expect(setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta("198.51.100.1") }, after(INVITE_TTL_MS + 1000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    await expect(previewToken(db.as(), raw, meta("198.51.100.2"), after(INVITE_TTL_MS + 1000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    await expect(previewToken(db.as(), raw, meta("198.51.100.3"), after(INVITE_TTL_MS - 1000))).resolves.toMatchObject({ kind: "INVITE", email: "new@acme.ch", partnerName: "Acme SA" });
  });

  it("two simultaneous uses: exactly one wins", async () => {
    await invite();
    const raw = tokenFromMail();
    const results = await Promise.allSettled([
      setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta("198.51.100.1") }, after(1000)),
      setPasswordWithToken(db.as(), { token: raw, password: "Second-Good-Pass-9", meta: meta("198.51.100.2") }, after(1000)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("a weak password does not use up the link", async () => {
    await invite();
    const raw = tokenFromMail();
    await expect(setPasswordWithToken(db.as(), { token: raw, password: "short", meta: meta() }, after(1000))).rejects.toMatchObject({ code: "PASSWORD_TOO_SHORT" });
    await expect(setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta() }, after(2000))).resolves.toBeTruthy();
  });

  it("a re-sent invitation replaces the previous link", async () => {
    await invite();
    const first = tokenFromMail();
    await invite();
    const second = tokenFromMail();
    expect(second).not.toBe(first);
    expect(db.tables.partnerUser).toHaveLength(1);
    await expect(setPasswordWithToken(db.as(), { token: first, password: GOOD, meta: meta() }, after(1000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    await expect(setPasswordWithToken(db.as(), { token: second, password: GOOD, meta: meta() }, after(1000))).resolves.toBeTruthy();
  });

  it("refuses an address that belongs to another partner or already has an account", async () => {
    const other = db.addPartner("OTHER");
    db.addUser(other.id, "taken@other.ch");
    await expect(invite("Taken@Other.ch")).rejects.toMatchObject({ code: "EMAIL_TAKEN" });
    db.addUser(partner.id, "member@acme.ch", { status: "ACTIVE" });
    await expect(invite("member@acme.ch")).rejects.toMatchObject({ code: "ALREADY_MEMBER" });
    await expect(invite("not-an-email")).rejects.toMatchObject({ code: "EMAIL_INVALID" });
  });

  it("a disabled user cannot use an old link", async () => {
    await invite();
    const raw = tokenFromMail();
    db.tables.partnerUser[0].status = "DISABLED";
    await expect(setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta() }, after(1000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
  });

  it("limits wrong-link attempts per address (429)", async () => {
    for (let i = 0; i < 10; i += 1) {
      await expect(setPasswordWithToken(db.as(), { token: `${"x".repeat(30)}${i}`, password: GOOD, meta: meta("198.51.100.5") }, after(i * 1000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
    }
    await expect(setPasswordWithToken(db.as(), { token: "y".repeat(30), password: GOOD, meta: meta("198.51.100.5") }, after(20_000))).rejects.toMatchObject({ status: 429 });
  });
});

describe("password reset", () => {
  const activeUser = async () => {
    const hash = (await import("../passwords")).hashPassword;
    return db.addUser(partner.id, "jane@acme.ch", { passwordHash: await hash("Old-Password-123"), name: "Jane" });
  };

  it("mails a 1 h link for a known address, then sets the password and signs old sessions out", async () => {
    const user = await activeUser();
    await requestPasswordReset(db.as(), { email: "JANE@acme.ch", meta: meta() }, { now: T0, mailer });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("jane@acme.ch");
    const raw = tokenFromMail();
    const [token] = db.tables.partnerAuthToken;
    expect(token).toMatchObject({ kind: "RESET", tokenHash: hashToken(raw) });
    expect(token.expiresAt.getTime() - T0.getTime()).toBe(RESET_TTL_MS);

    // a session opened before the reset
    expect(await verifyUserSession({ partnerId: partner.id, userId: user.id, sessionVersion: 0 }, { db: db.as(), now: () => T0.getTime(), terms: async () => ({ pending: false, agreement: null, acceptedAt: null }) })).toMatchObject({ ok: true });

    await setPasswordWithToken(db.as(), { token: raw, password: "Brand-New-Pass-77", meta: meta() }, after(10 * 60_000));
    expect(await loginWithPassword(db.as(), { email: "jane@acme.ch", password: "Old-Password-123", meta: meta("198.51.100.8") }, after(11 * 60_000))).toMatchObject({ ok: false });
    expect(await loginWithPassword(db.as(), { email: "jane@acme.ch", password: "Brand-New-Pass-77", meta: meta("198.51.100.9") }, after(12 * 60_000))).toMatchObject({ ok: true, sessionVersion: 1 });

    invalidateSessionCache();
    expect(await verifyUserSession({ partnerId: partner.id, userId: user.id, sessionVersion: 0 }, { db: db.as(), now: () => after(13 * 60_000).getTime(), terms: async () => ({ pending: false, agreement: null, acceptedAt: null }) })).toEqual({ ok: false, reason: "REVOKED" });
  });

  it("expires after 1 hour", async () => {
    await activeUser();
    await requestPasswordReset(db.as(), { email: "jane@acme.ch", meta: meta() }, { now: T0, mailer });
    const raw = tokenFromMail();
    await expect(setPasswordWithToken(db.as(), { token: raw, password: GOOD, meta: meta() }, after(RESET_TTL_MS + 1000))).rejects.toMatchObject({ code: "TOKEN_INVALID" });
  });

  it("answers the same for an unknown address and sends nothing", async () => {
    await activeUser();
    const known = await requestPasswordReset(db.as(), { email: "jane@acme.ch", meta: meta("198.51.100.1") }, { now: T0, mailer });
    const unknown = await requestPasswordReset(db.as(), { email: "ghost@acme.ch", meta: meta("198.51.100.2") }, { now: T0, mailer });
    const malformed = await requestPasswordReset(db.as(), { email: "nonsense", meta: meta("198.51.100.3") }, { now: T0, mailer });
    expect(known).toEqual(unknown);
    expect(unknown).toEqual(malformed);
    expect(sent).toHaveLength(1);
  });

  it("does not mail a disabled user", async () => {
    const user = await activeUser();
    user.status = "DISABLED";
    await requestPasswordReset(db.as(), { email: "jane@acme.ch", meta: meta() }, { now: T0, mailer });
    expect(sent).toHaveLength(0);
  });

  it("is limited to 5 requests per email and 10 per IP in 15 minutes (429)", async () => {
    await activeUser();
    for (let i = 0; i < 5; i += 1) await requestPasswordReset(db.as(), { email: "jane@acme.ch", meta: meta(`198.51.100.${i}`) }, { now: after(i * 1000), mailer });
    await expect(requestPasswordReset(db.as(), { email: "jane@acme.ch", meta: meta("198.51.100.77") }, { now: after(10_000), mailer })).rejects.toMatchObject({ status: 429 });
    for (let i = 0; i < 10; i += 1) await requestPasswordReset(db.as(), { email: `u${i}@acme.ch`, meta: meta("192.0.2.1") }, { now: after(i * 1000), mailer });
    await expect(requestPasswordReset(db.as(), { email: "other@acme.ch", meta: meta("192.0.2.1") }, { now: after(20_000), mailer })).rejects.toMatchObject({ status: 429 });
  });

  it("builds links from the environment only: no public address, no mail", async () => {
    delete process.env.PARTNER_PORTAL_BASE_URL;
    delete process.env.RETURNS_PUBLIC_BASE_URL;
    delete process.env.APP_BASE_URL;
    delete process.env.NEXT_PUBLIC_BASE_URL;
    await activeUser();
    await requestPasswordReset(db.as(), { email: "jane@acme.ch", meta: meta() }, { now: T0, mailer });
    expect(sent).toHaveLength(0);
  });
});
