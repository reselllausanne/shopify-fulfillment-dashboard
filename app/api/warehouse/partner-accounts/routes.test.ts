import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as any, role: "admin" as string | null }));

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
vi.mock("@/app/lib/staffAuth", () => ({ getStaffRoleFromRequest: async () => state.role }));
vi.mock("@/app/lib/mailer", () => ({
  getMailer: () => ({ sendRawEmail: async (i: any) => ({ ok: false, provider: "test", to: i.to, skipped: true, error: "not configured" }) }),
}));

import { FakeDb } from "@/lib/partnerAccounts/__tests__/fakeDb";
import { POST as applicationDecide } from "../partner-applications/[id]/route";
import { GET as applicationsGet } from "../partner-applications/route";
import { GET as checkKey } from "./check-key/route";
import { POST as userAction } from "./[partnerId]/users/[userId]/route";
import { POST as inviteUser } from "./[partnerId]/users/route";
import { GET as listGet, POST as createPost } from "./route";

let db: FakeDb;
const req = (method: string, url: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
const json = async (res: Response) => (await res.json()) as any;

beforeEach(() => {
  db = new FakeDb();
  state.db = db;
  state.role = "admin";
  process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
});

describe("staff protection", () => {
  it("every staff route answers 401 without a staff session", async () => {
    state.role = null;
    const ctx = { params: Promise.resolve({ partnerId: "p", userId: "u", id: "i" }) };
    expect((await listGet(req("GET", "/x"))).status).toBe(401);
    expect((await createPost(req("POST", "/x", {}))).status).toBe(401);
    expect((await checkKey(req("GET", "/x?key=A"))).status).toBe(401);
    expect((await inviteUser(req("POST", "/x", {}), ctx)).status).toBe(401);
    expect((await userAction(req("POST", "/x", {}), ctx)).status).toBe(401);
    expect((await applicationsGet(req("GET", "/x"))).status).toBe(401);
    expect((await applicationDecide(req("POST", "/x", {}), ctx)).status).toBe(401);
  });
});

describe("creating partners", () => {
  it("refuses a key that exists in any case (flo/Flo/FLO) and creates new ones in UPPERCASE with an OWNER invitation", async () => {
    for (const key of ["flo", "Flo", "FLO"]) db.addPartner(key);
    const refused = await createPost(req("POST", "/x", { key: "Flo", name: "Flo SA", ownerEmail: "boss@flo.ch" }));
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.code).toBe("KEY_TAKEN");
    expect(db.tables.partner).toHaveLength(3);
    expect(db.tables.partnerUser).toHaveLength(0);

    const created = await createPost(req("POST", "/x", { key: "newco", name: "New Co", ownerEmail: "Boss@NewCo.ch", ownerName: "Bea" }));
    expect(created.status).toBe(201);
    const data = (await json(created)).data;
    expect(data.partner.key).toBe("NEWCO");
    // no mailer configured: the link comes back for staff
    expect(data.invitation.delivery.sent).toBe(false);
    expect(data.invitation.link).toMatch(/^https:\/\/portal\.example\.ch\/partners\/set-password\?token=/);
    expect(db.tables.partnerUser[0]).toMatchObject({ email: "boss@newco.ch", accountRole: "OWNER", status: "INVITED" });
  });

  it("check-key reports availability without writing", async () => {
    db.addPartner("The");
    expect((await json(await checkKey(req("GET", "/x?key=THE")))).data).toMatchObject({ key: "THE", available: false, existing: ["The"] });
    expect((await json(await checkKey(req("GET", "/x?key=fresh")))).data).toMatchObject({ key: "FRESH", available: true });
    expect(db.tables.partner).toHaveLength(1);
  });

  it("an owner address already used elsewhere refuses before anything is created", async () => {
    const other = db.addPartner("OTHER");
    db.addUser(other.id, "boss@newco.ch");
    const res = await createPost(req("POST", "/x", { key: "NEWCO", name: "New Co", ownerEmail: "boss@newco.ch" }));
    expect(res.status).toBe(409);
    expect(db.tables.partner).toHaveLength(1);
  });
});

describe("managing users from the staff screen", () => {
  it("invites, and acts only on users of the partner named in the path", async () => {
    const a = db.addPartner("AAA");
    const b = db.addPartner("BBB");
    const inviteRes = await inviteUser(req("POST", "/x", { email: "m@a.ch", role: "MEMBER" }), { params: Promise.resolve({ partnerId: a.id }) });
    expect(inviteRes.status).toBe(201);
    const userOfB = db.addUser(b.id, "u@b.ch");
    const wrong = await userAction(req("POST", "/x", { action: "disable" }), { params: Promise.resolve({ partnerId: a.id, userId: userOfB.id }) });
    expect(wrong.status).toBe(404);
    expect(userOfB.status).toBe("ACTIVE");
    const ok = await userAction(req("POST", "/x", { action: "disable" }), { params: Promise.resolve({ partnerId: b.id, userId: userOfB.id }) });
    expect(ok.status).toBe(200);
    expect(userOfB).toMatchObject({ status: "DISABLED", sessionVersion: 1 });
    expect((await userAction(req("POST", "/x", { action: "nuke" }), { params: Promise.resolve({ partnerId: b.id, userId: userOfB.id }) })).status).toBe(400);
  });
});

describe("applications from the staff screen", () => {
  const application = () => ({ id: "app-1", kind: "COMPANY", companyName: "Sneaker Corner", contactName: "Léa", email: "lea@sc.ch", phone: "+41 79 1", expectedVolume: "UNDER_50", categories: ["SNEAKERS"], note: null, status: "PENDING", ipHash: "h", createdAt: new Date(), decidedAt: null, decidedBy: null, decisionNote: null, partnerId: null });

  it("lists, accepts (partner + OWNER invitation) and refuses; nothing is automatic", async () => {
    db.tables.partnerApplication.push(application(), { ...application(), id: "app-2", email: "x@y.ch" });
    const list = await json(await applicationsGet(req("GET", "/x?status=PENDING")));
    expect(list.data.items).toHaveLength(2);
    expect(db.tables.partner).toHaveLength(0);

    const accepted = await applicationDecide(req("POST", "/x", { action: "accept", key: "sc", name: "Sneaker Corner" }), { params: Promise.resolve({ id: "app-1" }) });
    expect(accepted.status).toBe(200);
    expect(db.tables.partner.map((p) => p.key)).toEqual(["SC"]);
    expect(db.tables.partnerUser[0]).toMatchObject({ email: "lea@sc.ch", accountRole: "OWNER" });

    const refused = await applicationDecide(req("POST", "/x", { action: "refuse", note: "non" }), { params: Promise.resolve({ id: "app-2" }) });
    expect(refused.status).toBe(200);
    expect(db.tables.partnerApplication.map((a) => a.status)).toEqual(["ACCEPTED", "REFUSED"]);
    expect((await applicationDecide(req("POST", "/x", { action: "accept", key: "SC2" }), { params: Promise.resolve({ id: "app-1" }) })).status).toBe(409);
    expect((await applicationDecide(req("POST", "/x", { action: "x" }), { params: Promise.resolve({ id: "app-1" }) })).status).toBe(400);
  });
});
