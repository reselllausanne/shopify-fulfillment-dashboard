import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as any }));

vi.mock("@/app/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, key) => {
        const value = state.db[key as string];
        return typeof value === "function" ? value.bind(state.db) : value;
      },
    }
  ),
}));
vi.mock("@/app/lib/mailer", () => ({
  getMailer: () => ({ sendRawEmail: async (i: any) => ({ ok: false, provider: "test", to: i.to, skipped: true, error: "not configured" }) }),
}));

import { createPartnerToken } from "@/app/lib/partnerAuth";
import { FakeDb } from "@/lib/partnerAccounts/__tests__/fakeDb";
import { invalidateSessionCache } from "@/lib/partnerAccounts/sessionCheck";
import { hashPassword } from "@/lib/partnerAccounts/passwords";
import { POST as loginPost } from "../auth/login/route";
import { GET as meGet } from "../me/route";
import { GET as profileGet, PATCH as profilePatch } from "./profile/route";
import { POST as passwordPost } from "./password/route";
import { GET as usersGet, POST as usersPost } from "./users/route";
import { DELETE as userDelete } from "./users/[userId]/route";
import { GET as termsGet, POST as termsPost } from "./terms/route";

let db: FakeDb;
let A: Record<string, any>;
let B: Record<string, any>;
let ownerA: Record<string, any>;
let memberA: Record<string, any>;
let ownerB: Record<string, any>;

const sessionCookie = async (user: Record<string, any>, partner: Record<string, any>, extra: Record<string, unknown> = {}) =>
  `partner_auth=${await createPartnerToken({
    partnerId: partner.id,
    partnerKey: partner.key,
    role: "partner",
    userId: user.id,
    userRole: user.accountRole,
    sessionVersion: user.sessionVersion,
    ...extra,
  })}`;

const req = (method: string, url: string, cookie?: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

const json = async (res: Response) => (await res.json()) as any;

beforeEach(async () => {
  db = new FakeDb();
  state.db = db;
  invalidateSessionCache();
  A = db.addPartner("AAA", { name: "Partner A" });
  B = db.addPartner("BBB", { name: "Partner B" });
  const hash = await hashPassword("Sunny-Day-2026!");
  ownerA = db.addUser(A.id, "owner@a.ch", { accountRole: "OWNER", passwordHash: hash, name: "Olivia" });
  memberA = db.addUser(A.id, "member@a.ch", { accountRole: "MEMBER", passwordHash: hash });
  ownerB = db.addUser(B.id, "owner@b.ch", { accountRole: "OWNER", passwordHash: hash });
});

describe("authentication on the account routes", () => {
  it("401 without a cookie, 403 for a quick-access session (no user)", async () => {
    expect((await profileGet(req("GET", "/api/partners/accounts/profile"))).status).toBe(401);
    const quick = `partner_auth=${await createPartnerToken({ partnerId: A.id, partnerKey: "AAA", role: "partner" })}`;
    const res = await profileGet(req("GET", "/api/partners/accounts/profile", quick));
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe("ACCOUNT_REQUIRED");
  });

  it("a quick-access session keeps working without touching the accounts tables", async () => {
    db.failTables.add("partnerUser");
    const quick = `partner_auth=${await createPartnerToken({ partnerId: A.id, partnerKey: "AAA", role: "partner" })}`;
    const res = await meGet(req("GET", "/api/partners/me", quick));
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, partner: { key: "AAA" }, user: null, termsPending: false });
  });

  it("/me tells who is signed in for an account session", async () => {
    const res = await meGet(req("GET", "/api/partners/me", await sessionCookie(ownerA, A)));
    expect(await json(res)).toMatchObject({ ok: true, user: { email: "owner@a.ch", role: "OWNER", name: "Olivia" }, termsPending: false });
  });

  it("a cookie whose session version is old, whose user was removed or whose partner is off is refused", async () => {
    const stale = await sessionCookie({ ...ownerA, sessionVersion: 9 }, A);
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", stale))).status).toBe(401);
    const forged = await sessionCookie(ownerA, B); // user of A with the partner id of B in the cookie
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", forged))).status).toBe(401);
    invalidateSessionCache();
    A.active = false;
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", await sessionCookie(ownerA, A)))).status).toBe(401);
  });
});

describe("OWNER and MEMBER", () => {
  it("lists users for an OWNER only, and only the OWNER's own partner", async () => {
    const res = await usersGet(req("GET", "/api/partners/accounts/users", await sessionCookie(ownerA, A)));
    expect(res.status).toBe(200);
    const emails = (await json(res)).data.users.map((u: any) => u.email).sort();
    expect(emails).toEqual(["member@a.ch", "owner@a.ch"]);
    const denied = await usersGet(req("GET", "/api/partners/accounts/users", await sessionCookie(memberA, A)));
    expect(denied.status).toBe(403);
    expect((await json(denied)).error.code).toBe("FORBIDDEN");
  });

  it("a MEMBER cannot invite or remove", async () => {
    const cookie = await sessionCookie(memberA, A);
    expect((await usersPost(req("POST", "/api/partners/accounts/users", cookie, { email: "x@a.ch" }))).status).toBe(403);
    const res = await userDelete(req("DELETE", `/api/partners/accounts/users/${ownerA.id}`, cookie), { params: Promise.resolve({ userId: ownerA.id }) });
    expect(res.status).toBe(403);
    expect(db.tables.partnerUser).toHaveLength(3);
  });

  it("an OWNER invites a MEMBER of his own partner; partner id and role in the body are ignored; no mailer returns the link", async () => {
    const res = await usersPost(req("POST", "/api/partners/accounts/users", await sessionCookie(ownerA, A), { email: "New@A.ch", partnerId: B.id, role: "OWNER", name: "Nico" }));
    expect(res.status).toBe(201);
    const data = (await json(res)).data;
    expect(data.delivery.sent).toBe(false);
    expect(data.link).toBeNull(); // no public base URL in this test environment
    const created = db.tables.partnerUser.find((u) => u.email === "new@a.ch")!;
    expect(created).toMatchObject({ partnerId: A.id, accountRole: "MEMBER", status: "INVITED" });
  });

  it("an OWNER removes a MEMBER; the removed member's cookie stops working at once", async () => {
    const memberCookie = await sessionCookie(memberA, A);
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", memberCookie))).status).toBe(200);
    const res = await userDelete(req("DELETE", `/api/partners/accounts/users/${memberA.id}`, await sessionCookie(ownerA, A)), { params: Promise.resolve({ userId: memberA.id }) });
    expect(res.status).toBe(200);
    expect(db.tables.partnerUser.find((u) => u.id === memberA.id)).toBeUndefined();
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", memberCookie))).status).toBe(401);
  });

  it("an OWNER cannot remove himself or another OWNER", async () => {
    const second = db.addUser(A.id, "owner2@a.ch", { accountRole: "OWNER" });
    const cookie = await sessionCookie(ownerA, A);
    const self = await userDelete(req("DELETE", `/api/partners/accounts/users/${ownerA.id}`, cookie), { params: Promise.resolve({ userId: ownerA.id }) });
    expect(self.status).toBe(409);
    const other = await userDelete(req("DELETE", `/api/partners/accounts/users/${second.id}`, cookie), { params: Promise.resolve({ userId: second.id }) });
    expect(other.status).toBe(403);
  });
});

describe("a user of partner A never acts on partner B", () => {
  it("cannot remove a user of B (answers not found, nothing deleted)", async () => {
    const res = await userDelete(req("DELETE", `/api/partners/accounts/users/${ownerB.id}`, await sessionCookie(ownerA, A)), { params: Promise.resolve({ userId: ownerB.id }) });
    expect(res.status).toBe(404);
    expect(db.tables.partnerUser.find((u) => u.id === ownerB.id)).toBeDefined();
  });

  it("profile reads and writes touch only the signed-in user", async () => {
    const cookie = await sessionCookie(ownerA, A);
    const res = await profilePatch(req("PATCH", "/api/partners/accounts/profile", cookie, { name: "Olivia Dupont", notifyOnSale: false, id: ownerB.id, partnerId: B.id, accountRole: "MEMBER" }));
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ id: ownerA.id, name: "Olivia Dupont", notifyOnSale: false, accountRole: "OWNER" });
    expect(ownerB.name).toBeNull();
    expect(ownerB.notifyOnSale).toBe(true);
  });

  it("a cookie naming another partner's id for a user fails the session check", async () => {
    const cookie = await sessionCookie(ownerB, A); // B's user claiming partner A
    expect((await usersGet(req("GET", "/api/partners/accounts/users", cookie))).status).toBe(401);
  });
});

describe("login route", () => {
  const login = (email: string, password: string, ip = "203.0.113.7") =>
    loginPost(req("POST", "/api/partners/auth/login", undefined, { email, password }, { "x-real-ip": ip }));

  it("sets an HttpOnly partner cookie that opens the portal, with the legacy response shape", async () => {
    const res = await login("OWNER@a.ch", "Sunny-Day-2026!");
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, success: true, partnerKey: "AAA", redirect: "/partners/dashboard" });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/partner_auth=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=lax/i);
    const cookie = setCookie.split(";")[0];
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", cookie))).status).toBe(200);
  });

  it("generic 401 for bad credentials; 429 with Retry-After after repeated failures", async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await login("owner@a.ch", "wrong-password-1", `198.51.100.${i}`);
      expect(res.status).toBe(401);
      expect((await json(res)).error).toBe("Adresse e-mail ou mot de passe incorrect.");
    }
    const blocked = await login("owner@a.ch", "Sunny-Day-2026!", "198.51.100.50");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("password change", () => {
  it("needs the current password, signs other sessions out and keeps this one", async () => {
    const oldCookie = await sessionCookie(ownerA, A);
    const wrong = await passwordPost(req("POST", "/api/partners/accounts/password", oldCookie, { current: "nope-nope-nope", next: "Brand-New-Pass-77" }));
    expect(wrong.status).toBe(400);
    expect((await json(wrong)).error.code).toBe("CURRENT_PASSWORD_WRONG");

    const res = await passwordPost(req("POST", "/api/partners/accounts/password", oldCookie, { current: "Sunny-Day-2026!", next: "Brand-New-Pass-77" }));
    expect(res.status).toBe(200);
    const fresh = (res.headers.get("set-cookie") ?? "").split(";")[0];
    expect(fresh).toMatch(/^partner_auth=/);
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", fresh))).status).toBe(200);
    invalidateSessionCache();
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", oldCookie))).status).toBe(401);
  });
});

describe("deposit agreement: accepting it is never required", () => {
  const withAgreement = () => db.addAgreement(A.id, 1, { saleAllowed: true, commissionRate: "0.1500", channels: ["GALAXUS"] });

  it("the portal API is open before the OWNER accepts, and the acceptance is recorded when it comes", async () => {
    const agreement = withAgreement();
    const owner = await sessionCookie(ownerA, A);
    expect(await json(await meGet(req("GET", "/api/partners/me", owner)))).toMatchObject({ ok: true, termsPending: true });
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", owner))).status).toBe(200);
    const terms = await json(await termsGet(req("GET", "/api/partners/accounts/terms", owner)));
    expect(terms.data).toMatchObject({ pending: true, canAccept: true, agreement: { id: agreement.id, version: 1, commissionRate: "0.1500", saleAllowed: true } });

    const accepted = await termsPost(req("POST", "/api/partners/accounts/terms", owner, { agreementId: agreement.id }, { "x-real-ip": "203.0.113.9" }));
    expect(accepted.status).toBe(200);
    expect(db.tables.partnerAgreementAcceptance[0]).toMatchObject({ partnerId: A.id, agreementId: agreement.id, version: 1, userId: ownerA.id });
    expect(JSON.stringify(db.tables.partnerAgreementAcceptance)).not.toContain("203.0.113.9");
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", owner))).status).toBe(200);
  });

  it("a MEMBER cannot accept, and works in the portal all the same", async () => {
    withAgreement();
    const member = await sessionCookie(memberA, A);
    expect((await termsPost(req("POST", "/api/partners/accounts/terms", member, {}))).status).toBe(403);
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", member))).status).toBe(200);
    expect(await json(await termsGet(req("GET", "/api/partners/accounts/terms", member)))).toMatchObject({ data: { pending: true, canAccept: false } });
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", await sessionCookie(ownerB, B)))).status).toBe(200);
  });

  it("a new ACTIVE version closes nothing; accepting a stale version is refused", async () => {
    const v1 = withAgreement();
    const owner = await sessionCookie(ownerA, A);
    await termsPost(req("POST", "/api/partners/accounts/terms", owner, { agreementId: v1.id }));
    invalidateSessionCache();
    v1.status = "ENDED";
    const v2 = db.addAgreement(A.id, 2, { commissionRate: "0.1000" });
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", owner))).status).toBe(200);
    const stale = await termsPost(req("POST", "/api/partners/accounts/terms", owner, { agreementId: v1.id }));
    expect(stale.status).toBe(409);
    expect((await json(stale)).error.code).toBe("TERMS_CHANGED");
    expect((await termsPost(req("POST", "/api/partners/accounts/terms", owner, { agreementId: v2.id }))).status).toBe(200);
    expect(db.tables.partnerAgreementAcceptance).toHaveLength(2);
  });

  it("a partner without an ACTIVE agreement, or a database without warehouse tables, is open too", async () => {
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", await sessionCookie(ownerA, A)))).status).toBe(200);
    invalidateSessionCache();
    db.failTables.add("warehouseDepositAgreement");
    expect((await profileGet(req("GET", "/api/partners/accounts/profile", await sessionCookie(ownerA, A)))).status).toBe(200);
  });
});
