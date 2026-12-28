/**
 * Integration test against a real (throwaway) Postgres: the additive migration, the Prisma queries and the
 * advisory lock are exercised for real. Skipped unless PARTNER_ACCOUNTS_IT_DATABASE_URL is set.
 *
 * Safety: refuses any database that is not `warehouse_accounts_test` on localhost. Emails are never sent (the
 * mailer is replaced by a stub that records them).
 *
 *   PARTNER_ACCOUNTS_IT_DATABASE_URL=postgresql://user:pass@127.0.0.1:54329/warehouse_accounts_test \
 *   PARTNER_ACCOUNTS_IT_CLIENT=/abs/path/to/generated/client   (optional: client generated for this schema)
 *   npx vitest run lib/partnerAccounts/__tests__/integration.pg.test.ts
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  role: "admin" as string | null,
  mailMode: "skipped" as "skipped" | "capture",
  mails: [] as Array<{ to: string; subject: string; text: string }>,
}));

vi.mock("@/app/lib/prisma", async () => {
  const url = process.env.PARTNER_ACCOUNTS_IT_DATABASE_URL;
  if (!url) return { prisma: {} };
  const parsed = new URL(url);
  if (!["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/warehouse_accounts_test") {
    throw new Error("Integration test refuses any database other than warehouse_accounts_test on localhost.");
  }
  // The schema reads DATABASE_URL / DIRECT_URL: point both at the guarded test database for this process only.
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;
  const { createRequire } = await import("node:module");
  const mod = createRequire(import.meta.url)(process.env.PARTNER_ACCOUNTS_IT_CLIENT || "@prisma/client");
  const client = new mod.PrismaClient({ datasourceUrl: url });
  await client.$connect();
  return { prisma: client };
});
vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: async () => state.role }));
vi.mock("@/app/lib/mailer", () => ({
  getMailer: () => ({
    sendRawEmail: async (i: any) => {
      if (state.mailMode === "capture") {
        state.mails.push({ to: i.to, subject: i.subject, text: String(i.textBody ?? "") });
        return { ok: true, provider: "test", to: i.to };
      }
      return { ok: false, provider: "test", to: i.to, skipped: true, error: "not configured" };
    },
  }),
}));

import { APPLICATION_CATEGORIES, APPLICATION_VOLUMES } from "@/lib/partnerAccounts/applicationOptions";
import { POST as applyPost } from "@/app/api/partners/apply/route";
import { POST as forgotPost } from "@/app/api/partners/auth/forgot/route";
import { POST as loginPost } from "@/app/api/partners/auth/login/route";
import { GET as previewGet, POST as setPasswordPost } from "@/app/api/partners/auth/set-password/route";
import { GET as meGet } from "@/app/api/partners/me/route";
import { POST as passwordPost } from "@/app/api/partners/accounts/password/route";
import { GET as profileGet } from "@/app/api/partners/accounts/profile/route";
import { GET as termsGet, POST as termsPost } from "@/app/api/partners/accounts/terms/route";
import { GET as usersGet, POST as usersPost } from "@/app/api/partners/accounts/users/route";
import { DELETE as userDelete } from "@/app/api/partners/accounts/users/[userId]/route";
import { GET as checkKeyGet } from "@/app/api/warehouse/partner-accounts/check-key/route";
import { POST as createPartnerPost } from "@/app/api/warehouse/partner-accounts/route";
import { GET as applicationsGet } from "@/app/api/warehouse/partner-applications/route";
import { POST as applicationDecide } from "@/app/api/warehouse/partner-applications/[id]/route";
import { invalidateSessionCache } from "@/lib/partnerAccounts/sessionCheck";

const enabled = Boolean(process.env.PARTNER_ACCOUNTS_IT_DATABASE_URL);
const RUN = Date.now().toString(36).toUpperCase();
const GOOD = "Sunny-Day-2026!";
const NEXT = "Moonlit-Night-2027!";

let prisma: any;
let ipCounter = 0;
const newIp = () => `10.${(Number.parseInt(RUN.slice(-2), 36) % 200) + 1}.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

const req = (method: string, url: string, o: { cookie?: string; body?: unknown; ip?: string } = {}) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: {
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      "x-real-ip": o.ip ?? newIp(),
      "user-agent": "integration-test",
    },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
const json = async (res: Response) => (await res.json()) as any;
const tokenOf = (link: string) => new URL(link).searchParams.get("token") as string;
const cookieOf = (res: Response) => {
  const m = /partner_auth=([^;]+)/.exec(res.headers.get("set-cookie") ?? "");
  return m ? `partner_auth=${m[1]}` : null;
};

const login = async (email: string, password: string, ip?: string) => loginPost(req("POST", "/api/partners/auth/login", { body: { email, password }, ip }));
const setPassword = async (token: string, password: string) => setPasswordPost(req("POST", "/api/partners/auth/set-password", { body: { token, password } }));

/** Staff creates a partner; returns ids and the set-password token (the mailer is "not configured": the link comes back). */
async function createPartner(key: string, ownerEmail: string) {
  const res = await createPartnerPost(req("POST", "/api/warehouse/partner-accounts", { body: { key, name: `Depositor ${key}`, ownerEmail, ownerName: "Olivia" } }));
  const body = await json(res);
  return { res, body, token: body.ok && body.data?.invitation?.link ? tokenOf(body.data.invitation.link) : null };
}
/** An account opened by staff starts with an agreement: the portal stays closed until the OWNER accepts it. */
async function acceptAgreement(cookie: string) {
  const terms = await json(await termsGet(req("GET", "/api/partners/accounts/terms", { cookie })));
  expect((await termsPost(req("POST", "/api/partners/accounts/terms", { cookie, body: { agreementId: terms.data.agreement.id } }))).status).toBe(200);
  invalidateSessionCache();
}
async function activeOwner(key: string, email: string, password = GOOD) {
  const { res, body, token } = await createPartner(key, email);
  expect(res.status).toBe(201);
  expect((await setPassword(token as string, password)).status).toBe(200);
  const lr = await login(email, password);
  expect(lr.status).toBe(200);
  const cookie = cookieOf(lr) as string;
  await acceptAgreement(cookie);
  return { partnerId: body.data.partner.id as string, partnerKey: body.data.partner.key as string, cookie: cookieOf(lr) as string };
}

const emails: string[] = [];
const keys: string[] = [];
const email = (label: string) => {
  const e = `${label}.${RUN.toLowerCase()}@it.example.ch`;
  emails.push(e);
  return e;
};

describe.skipIf(!enabled)("partner accounts on a real Postgres", () => {
  beforeAll(async () => {
    process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
    prisma = (await import("@/app/lib/prisma")).prisma;
    const [{ n }] = await prisma.$queryRawUnsafe("select current_database() as n");
    expect(n).toBe("warehouse_accounts_test");
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      const partners = await prisma.partner.findMany({ where: { key: { contains: RUN, mode: "insensitive" } }, select: { id: true } });
      const ids = partners.map((p: any) => p.id);
      const users = await prisma.partnerUser.findMany({ where: { partnerId: { in: ids } }, select: { id: true } });
      const userIds = users.map((u: any) => u.id);
      await prisma.partnerAuthToken.deleteMany({ where: { partnerUserId: { in: userIds } } });
      await prisma.partnerAgreementAcceptance.deleteMany({ where: { partnerId: { in: ids } } });
      await prisma.warehouseDepositAgreement.deleteMany({ where: { partnerId: { in: ids } } });
      await prisma.partnerApplication.deleteMany({ where: { email: { contains: RUN.toLowerCase() } } });
      await prisma.partnerLoginAudit.deleteMany({ where: { OR: [{ partnerId: { in: ids } }, { partnerUserId: { in: userIds } }] } });
      await prisma.partnerUser.deleteMany({ where: { partnerId: { in: ids } } });
      await prisma.partner.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  describe("partner keys", () => {
    it("refuses a key that exists in another case; a lowercase request is created uppercase", async () => {
      await prisma.partner.create({ data: { key: `Flo${RUN}`, name: "legacy mixed case" } });
      keys.push(`Flo${RUN}`);

      const check = await json(await checkKeyGet(req("GET", `/api/warehouse/partner-accounts/check-key?key=flo${RUN}`)));
      expect(check.data).toMatchObject({ key: `FLO${RUN}`, available: false, existing: [`Flo${RUN}`] });

      const refused = await createPartner(`flo${RUN}`, email("refused"));
      expect(refused.res.status).toBe(409);
      expect(refused.body.error.code).toBe("KEY_TAKEN");
      expect(await prisma.partner.count({ where: { key: { equals: `flo${RUN}`, mode: "insensitive" } } })).toBe(1);
      expect(await prisma.partnerUser.count({ where: { email: { contains: `refused.${RUN.toLowerCase()}` } } })).toBe(0);

      const ok = await createPartner(`it${RUN}k`, email("lower"));
      expect(ok.res.status).toBe(201);
      expect(ok.body.data.partner.key).toBe(`IT${RUN}K`);
      expect(await prisma.partner.count({ where: { key: `IT${RUN}K` } })).toBe(1);
    });

    it("eight concurrent creations of the same key in mixed cases: exactly one wins, the others get 409, never a 500 (advisory lock on real Postgres)", async () => {
      const spellings = [`RACE${RUN}`, `race${RUN}`, `Race${RUN}`, `rACE${RUN}`, `RACE${RUN}`, `race${RUN}`, `Race${RUN}`, `rACE${RUN}`];
      const results = await Promise.all(spellings.map((k, i) => createPartner(k, email(`race${i}`))));
      const statuses = results.map((r) => r.res.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
      expect(await prisma.partner.count({ where: { key: { equals: `RACE${RUN}`, mode: "insensitive" } } })).toBe(1);
      // the losers left nothing behind (partner and invited owner roll back together)
      expect(await prisma.partnerUser.count({ where: { partner: { key: `RACE${RUN}` } } })).toBe(1);
      expect(await prisma.partnerUser.count({ where: { email: { startsWith: "race", mode: "insensitive" }, partner: { is: null } } }).catch(() => 0)).toBe(0);
    });

    it("the schema has no unique index on lower(key) (production keeps flo/Flo/FLO duplicates)", async () => {
      const rows = await prisma.$queryRawUnsafe(`select indexdef from pg_indexes where tablename = 'Partner' and indexdef ilike '%lower%'`);
      expect(rows).toHaveLength(0);
    });
  });

  describe("invitation, set-password, login, change of password", () => {
    const ownerEmail = email("owner");
    const key = `IT${RUN}A`;
    let ownerId: string;
    let token: string;
    let cookie1: string;
    let cookie2: string;

    it("an invitation is stored hashed and its link works once", async () => {
      const created = await createPartner(key, ownerEmail);
      expect(created.res.status).toBe(201);
      expect(created.body.data.invitation).toMatchObject({ delivery: { sent: false }, user: { accountRole: "OWNER", status: "INVITED" } });
      token = created.token as string;
      ownerId = created.body.data.invitation.user.id;

      const rows = await prisma.partnerAuthToken.findMany({ where: { partnerUserId: ownerId } });
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0])).not.toContain(token);
      expect(rows[0]).toMatchObject({ kind: "INVITE", usedAt: null });
      const ttlH = (new Date(rows[0].expiresAt).getTime() - new Date(rows[0].createdAt).getTime()) / 3_600_000;
      expect(Math.round(ttlH)).toBe(72);
      const user = await prisma.partnerUser.findUnique({ where: { id: ownerId } });
      expect(user.passwordHash).toBe("unusable$invited");
      expect((await login(ownerEmail, "anything-at-all-123")).status).toBe(401);

      const preview = await json(await previewGet(req("GET", `/api/partners/auth/set-password?token=${encodeURIComponent(token)}`)));
      expect(preview.data).toMatchObject({ kind: "INVITE", email: ownerEmail });
    });

    it("a weak password is refused and keeps the link usable; a good one consumes it", async () => {
      expect((await setPassword(token, "short")).status).toBe(400);
      expect((await setPassword(token, GOOD)).status).toBe(200);
      const again = await setPassword(token, NEXT);
      expect(again.status).toBe(400);
      expect((await json(again)).error.code).toBe("TOKEN_INVALID");
      const user = await prisma.partnerUser.findUnique({ where: { id: ownerId } });
      expect(user).toMatchObject({ status: "ACTIVE", sessionVersion: 1 });
      expect(user.passwordHash.startsWith("scrypt$")).toBe(true);
      await acceptAgreement(cookieOf(await login(ownerEmail, GOOD)) as string);
    });

    it("an expired link is refused", async () => {
      const inv = await json(await usersPost(req("POST", "/api/partners/accounts/users", { cookie: (await login(ownerEmail, GOOD)).headers.get("set-cookie")!.split(";")[0], body: { email: email("late"), role: "OWNER", partnerId: "ignored" } })));
      expect(inv.data.user.accountRole).toBe("MEMBER");
      const lateToken = tokenOf(inv.data.link);
      await prisma.partnerAuthToken.updateMany({ where: { partnerUserId: inv.data.user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await setPassword(lateToken, GOOD)).status).toBe(400);
      expect((await previewGet(req("GET", `/api/partners/auth/set-password?token=${encodeURIComponent(lateToken)}`))).status).toBe(400);
    });

    it("login: success sets the session; a wrong password and an unknown address get the same answer", async () => {
      const ok = await login(ownerEmail, GOOD);
      expect(ok.status).toBe(200);
      cookie1 = cookieOf(ok) as string;
      cookie2 = cookieOf(await login(ownerEmail, GOOD)) as string;
      const profile = await json(await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: cookie1 })));
      expect(profile.data).toMatchObject({ email: ownerEmail, accountRole: "OWNER", notifyOnSale: true });
      const me = await json(await meGet(req("GET", "/api/partners/me", { cookie: cookie1 })));
      expect(me).toMatchObject({ partner: { key }, user: { email: ownerEmail, role: "OWNER" }, termsPending: false });

      const wrong = await login(ownerEmail, "Wrong-Password-1!");
      const unknown = await login(email("ghost"), "Wrong-Password-1!");
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(await json(wrong)).toEqual(await json(unknown));
      const audits = await prisma.partnerLoginAudit.findMany({ where: { partnerUserId: ownerId } });
      expect(audits.some((a: any) => a.success === true)).toBe(true);
      expect(audits.some((a: any) => a.success === false)).toBe(true);
      expect(JSON.stringify(audits)).not.toContain("10.");
    });

    it("5 failures for one address answer 429, even with the right password afterwards", async () => {
      const victim = await json(await usersPost(req("POST", "/api/partners/accounts/users", { cookie: cookie1, body: { email: email("member") } })));
      const memberEmail = victim.data.user.email as string;
      expect((await setPassword(tokenOf(victim.data.link), GOOD)).status).toBe(200);
      expect((await login(memberEmail, GOOD)).status).toBe(200);
      for (let i = 0; i < 5; i++) expect((await login(memberEmail, `Wrong-${i}-Password!`)).status).toBe(401);
      const blocked = await login(memberEmail, GOOD);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).toBeTruthy();
    });

    it("changing the password signs the old sessions out, keeps the current one, and the old password stops working", async () => {
      const wrongCurrent = await passwordPost(req("POST", "/api/partners/accounts/password", { cookie: cookie1, body: { current: "Not-My-Password-9", next: NEXT } }));
      expect(wrongCurrent.status).toBe(400);
      invalidateSessionCache();
      const res = await passwordPost(req("POST", "/api/partners/accounts/password", { cookie: cookie1, body: { current: GOOD, next: NEXT } }));
      expect(res.status).toBe(200);
      const fresh = cookieOf(res) as string;
      expect(fresh).toBeTruthy();
      invalidateSessionCache();
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: cookie1 }))).status).toBe(401); // old cookie
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: cookie2 }))).status).toBe(401); // other session
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: fresh }))).status).toBe(200);
      expect((await login(ownerEmail, GOOD)).status).toBe(401);
      expect((await login(ownerEmail, NEXT)).status).toBe(200);
      const user = await prisma.partnerUser.findUnique({ where: { id: ownerId } });
      expect(user.sessionVersion).toBe(2);
    });

    it("password reset by email: same answer for an unknown address, link works once, sessions revoked", async () => {
      const r = await activeOwner(`IT${RUN}R`, email("ownerr")); // its own account: the failures above count against `ownerEmail`
      const resetEmail = emails[emails.length - 1];
      state.mailMode = "capture";
      state.mails.length = 0;
      const known = await forgotPost(req("POST", "/api/partners/auth/forgot", { body: { email: resetEmail } }));
      const unknown = await forgotPost(req("POST", "/api/partners/auth/forgot", { body: { email: email("nobody") } }));
      expect(known.status).toBe(200);
      expect(await json(known)).toEqual(await json(unknown));
      for (let i = 0; i < 40 && state.mails.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      state.mailMode = "skipped";
      expect(state.mails).toHaveLength(1); // none for the unknown address
      expect(state.mails[0].to).toBe(resetEmail);
      const link = /https:\/\/portal\.example\.ch\/partners\/set-password\?token=[A-Za-z0-9_%-]+/.exec(state.mails[0].text)?.[0];
      expect(link).toBeTruthy();
      const resetToken = tokenOf(link as string);
      const user = await prisma.partnerUser.findFirst({ where: { email: resetEmail } });
      const row = await prisma.partnerAuthToken.findFirst({ where: { partnerUserId: user.id, kind: "RESET", usedAt: null } });
      expect(Math.round((new Date(row.expiresAt).getTime() - new Date(row.createdAt).getTime()) / 60_000)).toBe(60);
      expect(JSON.stringify(row)).not.toContain(resetToken);

      expect((await setPassword(resetToken, NEXT)).status).toBe(200);
      expect((await setPassword(resetToken, GOOD)).status).toBe(400); // single use
      invalidateSessionCache();
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: r.cookie }))).status).toBe(401); // earlier session revoked
      expect((await login(resetEmail, GOOD)).status).toBe(401);
      expect((await login(resetEmail, NEXT)).status).toBe(200);
    });
  });

  describe("OWNER, MEMBER and partner isolation", () => {
    it("a user of partner A never acts on partner B", async () => {
      const a = await activeOwner(`IT${RUN}P`, email("ownerp"));
      const b = await activeOwner(`IT${RUN}Q`, email("ownerq"));
      const inviteB = await json(await usersPost(req("POST", "/api/partners/accounts/users", { cookie: b.cookie, body: { email: email("memberq") } })));
      const memberBId = inviteB.data.user.id as string;

      const del = await userDelete(req("DELETE", `/api/partners/accounts/users/${memberBId}`, { cookie: a.cookie }), { params: Promise.resolve({ userId: memberBId }) });
      expect(del.status).toBe(404);
      expect(await prisma.partnerUser.count({ where: { id: memberBId } })).toBe(1);
      const listA = await json(await usersGet(req("GET", "/api/partners/accounts/users", { cookie: a.cookie })));
      expect(listA.data.users.map((u: any) => u.email)).toEqual([expect.stringContaining("ownerp.")]);

      // A invites with partnerId/role of B in the body: still a MEMBER of A
      const inviteA = await json(await usersPost(req("POST", "/api/partners/accounts/users", { cookie: a.cookie, body: { email: email("membera"), partnerId: b.partnerId, role: "OWNER" } })));
      const created = await prisma.partnerUser.findUnique({ where: { id: inviteA.data.user.id } });
      expect(created).toMatchObject({ partnerId: a.partnerId, accountRole: "MEMBER" });

      const me = await json(await meGet(req("GET", "/api/partners/me", { cookie: a.cookie })));
      expect(me.partner.key).toBe(a.partnerKey);
    });

    it("a MEMBER cannot invite, list or remove; an OWNER removes him and his session ends", async () => {
      const o = await activeOwner(`IT${RUN}M`, email("ownerm"));
      const inv = await json(await usersPost(req("POST", "/api/partners/accounts/users", { cookie: o.cookie, body: { email: email("memberm") } })));
      const memberEmail = inv.data.user.email as string;
      expect((await setPassword(tokenOf(inv.data.link), GOOD)).status).toBe(200);
      const memberCookie = cookieOf(await login(memberEmail, GOOD)) as string;
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: memberCookie }))).status).toBe(200);
      expect((await usersPost(req("POST", "/api/partners/accounts/users", { cookie: memberCookie, body: { email: email("x") } }))).status).toBe(403);
      expect((await usersGet(req("GET", "/api/partners/accounts/users", { cookie: memberCookie }))).status).toBe(403);

      const gone = await userDelete(req("DELETE", `/api/partners/accounts/users/${inv.data.user.id}`, { cookie: o.cookie }), { params: Promise.resolve({ userId: inv.data.user.id }) });
      expect(gone.status).toBe(200);
      invalidateSessionCache();
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: memberCookie }))).status).toBe(401);
      expect(await prisma.partnerAuthToken.count({ where: { partnerUserId: inv.data.user.id, usedAt: null } })).toBe(0); // link revoked
      expect(await prisma.partnerUser.count({ where: { id: inv.data.user.id } })).toBe(0);
    });
  });

  describe("applications", () => {
    const ip = newIp();
    const form = (label: string, extra: Record<string, unknown> = {}) => ({
      kind: "COMPANY",
      companyName: `Company ${label}`,
      contactName: `Contact ${label}`,
      email: email(`app-${label}`),
      phone: "+41 79 123 45 67",
      expectedVolume: APPLICATION_VOLUMES[0],
      categories: [APPLICATION_CATEGORIES[0]],
      ...extra,
    });
    const submit = (body: unknown) => applyPost(req("POST", "/api/partners/apply", { body, ip }));
    let firstId: string;

    it("limits submissions per IP (5 per hour, then 429); a honeypot fill is silently dropped", async () => {
      for (let i = 1; i <= 5; i++) expect((await submit(form(`n${i}`))).status).toBe(200);
      const sixth = await submit(form("n6"));
      expect(sixth.status).toBe(429);
      expect(await prisma.partnerApplication.count({ where: { email: { contains: RUN.toLowerCase() } } })).toBe(5);
      const bot = await applyPost(req("POST", "/api/partners/apply", { body: form("bot", { website: "http://spam" }), ip: newIp() }));
      expect(bot.status).toBe(200);
      expect(await prisma.partnerApplication.count({ where: { email: { contains: `app-bot.${RUN.toLowerCase()}` } } })).toBe(0);
      const row = await prisma.partnerApplication.findFirst({ where: { email: { contains: `app-n1.${RUN.toLowerCase()}` } } });
      expect(row.status).toBe("PENDING");
      expect(row.ipHash).not.toContain(ip);
      firstId = row.id;
    });

    it("staff lists applications; nothing is created before a decision", async () => {
      const list = await json(await applicationsGet(req("GET", "/api/warehouse/partner-applications?status=PENDING")));
      expect(list.data.items.filter((a: any) => a.email.includes(RUN.toLowerCase())).length).toBeGreaterThanOrEqual(5);
      expect(await prisma.partner.count({ where: { name: { contains: "Company n1" } } })).toBe(0);
    });

    it("accepting with a key that exists in another case is refused and leaves the application PENDING", async () => {
      await prisma.partner.create({ data: { key: `Ner${RUN}`, name: "legacy" } });
      const res = await applicationDecide(req("POST", `/api/warehouse/partner-applications/${firstId}`, { body: { action: "accept", key: `ner${RUN}` } }), { params: Promise.resolve({ id: firstId }) });
      expect(res.status).toBe(409);
      expect((await prisma.partnerApplication.findUnique({ where: { id: firstId } })).status).toBe("PENDING");
    });

    it("accept = partner with an uppercase key + OWNER invitation; a second accept is refused; refuse records the decision", async () => {
      const res = await applicationDecide(req("POST", `/api/warehouse/partner-applications/${firstId}`, { body: { action: "accept", key: `it${RUN}z` } }), { params: Promise.resolve({ id: firstId }) });
      expect(res.status).toBe(200);
      const data = (await json(res)).data;
      expect(data.partner.key).toBe(`IT${RUN}Z`);
      expect(data.invitation.user).toMatchObject({ accountRole: "OWNER", status: "INVITED" });
      const app = await prisma.partnerApplication.findUnique({ where: { id: firstId } });
      expect(app).toMatchObject({ status: "ACCEPTED", partnerId: data.partner.id });
      expect((await setPassword(tokenOf(data.invitation.link), GOOD)).status).toBe(200);
      expect((await login(data.invitation.user.email, GOOD)).status).toBe(200);

      const again = await applicationDecide(req("POST", `/api/warehouse/partner-applications/${firstId}`, { body: { action: "accept", key: `it${RUN}y` } }), { params: Promise.resolve({ id: firstId }) });
      expect(again.status).toBe(409);
      expect(await prisma.partner.count({ where: { key: `IT${RUN}Y` } })).toBe(0);

      const other = await prisma.partnerApplication.findFirst({ where: { email: { contains: `app-n2.${RUN.toLowerCase()}` } } });
      const refuse = await applicationDecide(req("POST", `/api/warehouse/partner-applications/${other.id}`, { body: { action: "refuse", note: "Hors périmètre" } }), { params: Promise.resolve({ id: other.id }) });
      expect(refuse.status).toBe(200);
      expect(await prisma.partnerApplication.findUnique({ where: { id: other.id } })).toMatchObject({ status: "REFUSED", decisionNote: "Hors périmètre" });
    });
  });

  describe("acceptance of the deposit agreement", () => {
    it("the portal is closed until the OWNER accepts the active version; a MEMBER cannot accept; a new version asks again", async () => {
      const o = await activeOwner(`IT${RUN}T`, email("ownert"));
      const inv = await json(await usersPost(req("POST", "/api/partners/accounts/users", { cookie: o.cookie, body: { email: email("membert") } })));
      expect((await setPassword(tokenOf(inv.data.link), GOOD)).status).toBe(200);
      const memberCookie = cookieOf(await login(inv.data.user.email, GOOD)) as string;

      // The account opened by staff already has version 1 (activeOwner accepted it): start again before any acceptance.
      const v1 = await prisma.warehouseDepositAgreement.findFirst({ where: { partnerId: o.partnerId, status: "ACTIVE" } });
      expect(v1).toMatchObject({ version: 1, saleAllowed: true });
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: o.cookie }))).status).toBe(200);
      await prisma.partnerAgreementAcceptance.deleteMany({ where: { partnerId: o.partnerId } });
      invalidateSessionCache();
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: o.cookie }))).status).toBe(401);
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: memberCookie }))).status).toBe(401);
      const me = await json(await meGet(req("GET", "/api/partners/me", { cookie: o.cookie })));
      expect(me.termsPending).toBe(true);
      const status = await json(await termsGet(req("GET", "/api/partners/accounts/terms", { cookie: o.cookie })));
      expect(status.data).toMatchObject({ pending: true, canAccept: true, agreement: { id: v1.id, version: 1 } });

      expect((await termsPost(req("POST", "/api/partners/accounts/terms", { cookie: memberCookie, body: { agreementId: v1.id } }))).status).toBe(403);
      const stale = await termsPost(req("POST", "/api/partners/accounts/terms", { cookie: o.cookie, body: { agreementId: "00000000-0000-0000-0000-000000000000" } }));
      expect(stale.status).toBe(409);
      expect((await json(stale)).error.code).toBe("TERMS_CHANGED");
      expect(await prisma.partnerAgreementAcceptance.count({ where: { partnerId: o.partnerId } })).toBe(0);

      const ip = newIp();
      const accepted = await termsPost(req("POST", "/api/partners/accounts/terms", { cookie: o.cookie, body: { agreementId: v1.id }, ip }));
      expect(accepted.status).toBe(200);
      const rows = await prisma.partnerAgreementAcceptance.findMany({ where: { partnerId: o.partnerId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ agreementId: v1.id, version: 1 });
      expect(rows[0].userId).toBeTruthy();
      expect(JSON.stringify(rows[0])).not.toContain(ip);
      invalidateSessionCache();
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: o.cookie }))).status).toBe(200);
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: memberCookie }))).status).toBe(200);

      // second click: same result, still one row; the database itself refuses a duplicate
      expect((await termsPost(req("POST", "/api/partners/accounts/terms", { cookie: o.cookie, body: { agreementId: v1.id } }))).status).toBe(200);
      expect(await prisma.partnerAgreementAcceptance.count({ where: { partnerId: o.partnerId } })).toBe(1);
      await expect(prisma.partnerAgreementAcceptance.create({ data: { partnerId: o.partnerId, agreementId: v1.id, version: 1, userId: "x", acceptedAt: new Date(), ipHash: "x" } })).rejects.toMatchObject({ code: "P2002" });

      // a new ACTIVE version: pending again
      await prisma.warehouseDepositAgreement.update({ where: { id: v1.id }, data: { status: "ENDED" } });
      const v2 = await prisma.warehouseDepositAgreement.create({ data: { partnerId: o.partnerId, version: 2, status: "ACTIVE", saleAllowed: true } });
      invalidateSessionCache();
      expect((await profileGet(req("GET", "/api/partners/accounts/profile", { cookie: o.cookie }))).status).toBe(401);
      expect((await termsPost(req("POST", "/api/partners/accounts/terms", { cookie: o.cookie, body: { agreementId: v2.id } }))).status).toBe(200);
      expect(await prisma.partnerAgreementAcceptance.count({ where: { partnerId: o.partnerId } })).toBe(2);
    });
  });
});
