import { beforeEach, describe, expect, it, vi } from "vitest";
import { changePassword, getProfile, listPartnerUsers, removeMember, updateProfile } from "../members";
import { listNotificationRecipients, notifyPartnerUsers } from "../notify";
import { hashPassword, verifyPasswordHash } from "../passwords";
import { acceptTerms } from "../terms";
import type { SessionUser } from "../types";
import { FakeDb } from "./fakeDb";

let db: FakeDb;
let A: Record<string, any>;
let B: Record<string, any>;
const asUser = (user: Record<string, any>, partner: Record<string, any>): SessionUser => ({
  partnerId: partner.id,
  partnerKey: partner.key,
  userId: user.id,
  userRole: user.accountRole,
});
const meta = { ip: "203.0.113.7", userAgent: "vitest" };

beforeEach(() => {
  db = new FakeDb();
  A = db.addPartner("AAA");
  B = db.addPartner("BBB");
});

describe("OWNER vs MEMBER (service level)", () => {
  it("a MEMBER can neither list users, remove users nor accept the agreement; an OWNER can", async () => {
    const owner = db.addUser(A.id, "o@a.ch", { accountRole: "OWNER" });
    const member = db.addUser(A.id, "m@a.ch", { accountRole: "MEMBER" });
    const agreement = db.addAgreement(A.id, 1);
    await expect(listPartnerUsers(db.as(), asUser(member, A))).rejects.toMatchObject({ status: 403 });
    await expect(removeMember(db.as(), asUser(member, A), owner.id)).rejects.toMatchObject({ status: 403 });
    await expect(acceptTerms(db.as(), asUser(member, A), { agreementId: agreement.id, meta })).rejects.toMatchObject({ status: 403 });
    expect(await listPartnerUsers(db.as(), asUser(owner, A))).toHaveLength(2);
    await expect(acceptTerms(db.as(), asUser(owner, A), { agreementId: agreement.id, meta })).resolves.toMatchObject({ pending: false });
  });

  it("an OWNER of A cannot reach users or profiles of B", async () => {
    const ownerA = db.addUser(A.id, "o@a.ch", { accountRole: "OWNER" });
    const userB = db.addUser(B.id, "u@b.ch", { accountRole: "MEMBER" });
    await expect(removeMember(db.as(), asUser(ownerA, A), userB.id)).rejects.toMatchObject({ status: 404 });
    // a session naming B's user with A's partner finds nothing
    await expect(getProfile(db.as(), { ...asUser(userB, A) })).rejects.toMatchObject({ status: 404 });
    await expect(updateProfile(db.as(), { ...asUser(userB, A) }, { name: "Hacked" })).rejects.toMatchObject({ status: 404 });
    expect(userB.name).toBeNull();
  });

  it("acceptance is recorded once even if two owners click at the same time", async () => {
    const o1 = db.addUser(A.id, "o1@a.ch");
    const o2 = db.addUser(A.id, "o2@a.ch");
    const agreement = db.addAgreement(A.id, 1);
    await Promise.all([
      acceptTerms(db.as(), asUser(o1, A), { agreementId: agreement.id, meta }),
      acceptTerms(db.as(), asUser(o2, A), { agreementId: agreement.id, meta }),
    ]);
    expect(db.tables.partnerAgreementAcceptance).toHaveLength(1);
  });

  it("an agreement of another partner is never offered", async () => {
    const o = db.addUser(A.id, "o@a.ch");
    db.addAgreement(B.id, 1);
    await expect(acceptTerms(db.as(), asUser(o, A), { meta })).rejects.toMatchObject({ code: "NO_ACTIVE_AGREEMENT" });
  });
});

describe("profile, password and notification preferences", () => {
  it("validates and stores name and preferences per user", async () => {
    const u = db.addUser(A.id, "o@a.ch");
    const other = db.addUser(A.id, "p@a.ch");
    await expect(updateProfile(db.as(), asUser(u, A), { name: 12 })).rejects.toMatchObject({ status: 400 });
    await expect(updateProfile(db.as(), asUser(u, A), { notifyOnSale: "yes" })).rejects.toMatchObject({ status: 400 });
    await updateProfile(db.as(), asUser(u, A), { name: "  Olivia ", notifyOnPayout: false });
    expect(u).toMatchObject({ name: "Olivia", notifyOnSale: true, notifyOnPayout: false });
    expect(other).toMatchObject({ name: null, notifyOnPayout: true });
  });

  it("changePassword needs the current password, bumps the session version and rejects weak or unchanged passwords", async () => {
    const u = db.addUser(A.id, "o@a.ch", { passwordHash: await hashPassword("Current-Pass-123") });
    const actor = asUser(u, A);
    await expect(changePassword(db.as(), actor, { current: "wrong-wrong-1", next: "Next-Pass-12345", meta })).rejects.toMatchObject({ code: "CURRENT_PASSWORD_WRONG" });
    await expect(changePassword(db.as(), actor, { current: "Current-Pass-123", next: "short", meta })).rejects.toMatchObject({ code: "PASSWORD_TOO_SHORT" });
    await expect(changePassword(db.as(), actor, { current: "Current-Pass-123", next: "Current-Pass-123", meta })).rejects.toMatchObject({ code: "PASSWORD_UNCHANGED" });
    const { sessionVersion } = await changePassword(db.as(), actor, { current: "Current-Pass-123", next: "Next-Pass-12345", meta });
    expect(sessionVersion).toBe(1);
    expect((await verifyPasswordHash("Next-Pass-12345", u.passwordHash)).ok).toBe(true);
  });

  it("repeated wrong current passwords hit the same rate limit as a login (429)", async () => {
    const u = db.addUser(A.id, "o@a.ch", { passwordHash: await hashPassword("Current-Pass-123") });
    for (let i = 0; i < 5; i += 1) {
      await expect(changePassword(db.as(), asUser(u, A), { current: "wrong-wrong-1", next: "Next-Pass-12345", meta })).rejects.toMatchObject({ code: "CURRENT_PASSWORD_WRONG" });
    }
    await expect(changePassword(db.as(), asUser(u, A), { current: "Current-Pass-123", next: "Next-Pass-12345", meta })).rejects.toMatchObject({ status: 429 });
  });

  it("notifications go only to active users who asked for that kind of email", async () => {
    db.addUser(A.id, "all@a.ch");
    db.addUser(A.id, "nosale@a.ch", { notifyOnSale: false });
    db.addUser(A.id, "invited@a.ch", { status: "INVITED" });
    db.addUser(B.id, "other@b.ch");
    expect((await listNotificationRecipients(db.as(), A.id, "SALE")).map((r) => r.email)).toEqual(["all@a.ch"]);
    expect((await listNotificationRecipients(db.as(), A.id, "PAYOUT")).map((r) => r.email).sort()).toEqual(["all@a.ch", "nosale@a.ch"]);
    const mailer = { sendRawEmail: vi.fn(async (i: any) => ({ ok: true as const, provider: "t", to: i.to })) };
    const res = await notifyPartnerUsers(db.as(), { partnerId: A.id, partnerName: "A", kind: "SALE", lines: ["1 × Air Max 90 — 120 CHF"] }, mailer);
    expect(res).toEqual({ attempted: 1, sent: 1 });
    expect(mailer.sendRawEmail.mock.calls[0][0]).toMatchObject({ to: "all@a.ch", subject: "Une de vos paires a été vendue" });
  });

  it("a partner's mail reaches the partner (never redirected by POSTMARK_OVERRIDE_TO) and links the right page", async () => {
    process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
    db.addUser(A.id, "all@a.ch");
    const mailer = { sendRawEmail: vi.fn(async (i: any) => ({ ok: true as const, provider: "t", to: i.to })) };
    await notifyPartnerUsers(db.as(), { partnerId: A.id, partnerName: "A", kind: "SALE", lines: ["x"] }, mailer);
    await notifyPartnerUsers(db.as(), { partnerId: A.id, partnerName: "A", kind: "PAYOUT", lines: ["CHF 120.00, relevé n° 2026-000001"] }, mailer);
    const [sale, payout] = mailer.sendRawEmail.mock.calls.map((c) => c[0]);
    expect(sale.ignoreOverride).toBe(true);
    expect(sale.textBody).toContain("https://portal.example.ch/partners/sales");
    expect(payout).toMatchObject({ ignoreOverride: true, subject: "Un versement a été effectué" });
    expect(payout.textBody).toContain("https://portal.example.ch/partners/solde");
    expect(payout.textBody).not.toContain("/partners/sales");
  });
});
