import { beforeEach, describe, expect, it, vi } from "vitest";
import { acceptApplication, listApplications, refuseApplication, submitApplication } from "../applications";
import { FakeDb } from "./fakeDb";

const T0 = new Date("2026-12-10T10:00:00Z");
const meta = (ip = "203.0.113.7") => ({ ip, userAgent: "vitest" });
const form = (extra: Record<string, unknown> = {}) => ({
  kind: "COMPANY",
  companyName: "Sneaker Corner Sàrl",
  contactName: "Léa Martin",
  email: "Lea@Sneaker-Corner.ch",
  phone: "+41 79 123 45 67",
  expectedVolume: "FROM_50_TO_200",
  categories: ["SNEAKERS", "APPAREL"],
  note: "Stock de 300 paires",
  ...extra,
});
const sent: any[] = [];
const mailer = { sendRawEmail: vi.fn(async (input: any) => (sent.push(input), { ok: true as const, provider: "test", to: input.to })) };

let db: FakeDb;
beforeEach(() => {
  db = new FakeDb();
  sent.length = 0;
  process.env.PARTNER_PORTAL_BASE_URL = "https://portal.example.ch";
});

describe("applications", () => {
  it("stores a PENDING application and creates nothing else (no automatic acceptance)", async () => {
    await expect(submitApplication(db.as(), form(), meta(), T0)).resolves.toEqual({ accepted: true });
    expect(db.tables.partnerApplication).toHaveLength(1);
    expect(db.tables.partnerApplication[0]).toMatchObject({ status: "PENDING", email: "lea@sneaker-corner.ch", categories: ["SNEAKERS", "APPAREL"] });
    expect(db.tables.partner).toHaveLength(0);
    expect(db.tables.partnerUser).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(JSON.stringify(db.tables.partnerApplication)).not.toContain("203.0.113.7");
  });

  it("validates the form", async () => {
    await expect(submitApplication(db.as(), form({ kind: "X" }), meta())).rejects.toMatchObject({ code: "KIND_INVALID" });
    await expect(submitApplication(db.as(), form({ companyName: "" }), meta())).rejects.toMatchObject({ code: "COMPANY_REQUIRED" });
    await expect(submitApplication(db.as(), form({ kind: "PERSON", companyName: "" }), meta())).resolves.toBeTruthy();
    await expect(submitApplication(db.as(), form({ email: "nope" }), meta())).rejects.toMatchObject({ code: "EMAIL_INVALID" });
    await expect(submitApplication(db.as(), form({ phone: "abc" }), meta())).rejects.toMatchObject({ code: "PHONE_INVALID" });
    await expect(submitApplication(db.as(), form({ expectedVolume: "HUGE" }), meta())).rejects.toMatchObject({ code: "VOLUME_INVALID" });
    await expect(submitApplication(db.as(), form({ categories: [] }), meta())).rejects.toMatchObject({ code: "CATEGORIES_REQUIRED" });
  });

  it("drops bots (honeypot), duplicates of a pending application and existing accounts, silently", async () => {
    await submitApplication(db.as(), form({ website: "http://spam" }), meta("198.51.100.1"), T0);
    expect(db.tables.partnerApplication).toHaveLength(0);
    await submitApplication(db.as(), form(), meta("198.51.100.2"), T0);
    await submitApplication(db.as(), form({ email: "LEA@sneaker-corner.ch" }), meta("198.51.100.3"), T0);
    expect(db.tables.partnerApplication).toHaveLength(1);
    const partner = db.addPartner("OLD");
    db.addUser(partner.id, "known@old.ch");
    await expect(submitApplication(db.as(), form({ email: "known@old.ch" }), meta("198.51.100.4"), T0)).resolves.toEqual({ accepted: true });
    expect(db.tables.partnerApplication).toHaveLength(1);
  });

  it("limits to 5 applications per IP per hour (429)", async () => {
    for (let i = 0; i < 5; i += 1) await submitApplication(db.as(), form({ email: `p${i}@x.ch` }), meta(), T0);
    await expect(submitApplication(db.as(), form({ email: "p6@x.ch" }), meta(), T0)).rejects.toMatchObject({ status: 429 });
    await expect(submitApplication(db.as(), form({ email: "p6@x.ch" }), meta(), new Date(T0.getTime() + 61 * 60_000))).resolves.toBeTruthy();
  });

  it("accept creates the partner under an UPPERCASE key and invites the OWNER, in one go", async () => {
    await submitApplication(db.as(), form(), meta(), T0);
    const [app] = await listApplications(db.as(), { status: "PENDING" });
    expect(app.suggestedKey).toBe("SCS");
    const res = await acceptApplication(db.as(), { id: app.id, key: "scs", name: "Sneaker Corner", decidedBy: "staff:admin" }, { now: T0, mailer });
    expect(res.partner).toMatchObject({ key: "SCS", name: "Sneaker Corner" });
    expect(res.invitation.delivery.sent).toBe(true);
    expect(db.tables.partnerUser[0]).toMatchObject({ email: "lea@sneaker-corner.ch", accountRole: "OWNER", status: "INVITED", partnerId: res.partner.id });
    expect(db.tables.partnerApplication[0]).toMatchObject({ status: "ACCEPTED", partnerId: res.partner.id, decidedBy: "staff:admin" });
    expect(sent[0].to).toBe("lea@sneaker-corner.ch");
    // Version 1 of the deposit agreement, ACTIVE, with the defaults: his pairs can be received and sold at once.
    expect(db.tables.warehouseDepositAgreement).toHaveLength(1);
    expect(db.tables.warehouseDepositAgreement[0]).toMatchObject({ partnerId: res.partner.id, version: 1, status: "ACTIVE", saleAllowed: true, commissionRate: null, payoutFrequency: "BIWEEKLY", returnWindowDays: 14, minPayoutRappen: 5000 });
  });

  it("accept is refused when the key exists in any case, and nothing is left half done", async () => {
    db.addPartner("Scs");
    await submitApplication(db.as(), form(), meta(), T0);
    const [app] = await listApplications(db.as());
    await expect(acceptApplication(db.as(), { id: app.id, key: "SCS", decidedBy: "staff:admin" }, { now: T0, mailer })).rejects.toMatchObject({ code: "KEY_TAKEN" });
    expect(db.tables.partnerApplication[0].status).toBe("PENDING");
    expect(db.tables.partner).toHaveLength(1);
    expect(db.tables.partnerUser).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("accept rolls back when the OWNER address is already used by another account", async () => {
    const other = db.addPartner("OTHER");
    db.addUser(other.id, "lea@sneaker-corner.ch");
    // the public form drops it; staff may still receive the same person through another application row
    db.tables.partnerApplication.push({ id: "app-1", kind: "PERSON", companyName: null, contactName: "Léa", email: "lea@sneaker-corner.ch", phone: "+41 79 1", expectedVolume: "UNDER_50", categories: ["OTHER"], note: null, status: "PENDING", ipHash: "h", createdAt: T0, decidedAt: null, decidedBy: null, decisionNote: null, partnerId: null });
    await expect(acceptApplication(db.as(), { id: "app-1", key: "LEA", decidedBy: "staff:admin" }, { now: T0, mailer })).rejects.toMatchObject({ code: "EMAIL_TAKEN" });
    expect(db.tables.warehouseDepositAgreement).toHaveLength(0);
    expect(db.tables.partnerApplication[0].status).toBe("PENDING");
    expect(db.tables.partner.map((p) => p.key)).toEqual(["OTHER"]);
  });

  it("a decided application cannot be decided again", async () => {
    await submitApplication(db.as(), form(), meta(), T0);
    const [app] = await listApplications(db.as());
    await acceptApplication(db.as(), { id: app.id, key: "SCS", decidedBy: "staff:admin" }, { now: T0, mailer });
    await expect(acceptApplication(db.as(), { id: app.id, key: "SCS2", decidedBy: "staff:admin" }, { now: T0, mailer })).rejects.toMatchObject({ code: "ALREADY_DECIDED" });
    await expect(refuseApplication(db.as(), { id: app.id, decidedBy: "staff:admin" })).rejects.toMatchObject({ code: "ALREADY_DECIDED" });
    await expect(refuseApplication(db.as(), { id: "missing", decidedBy: "staff:admin" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuse records the decision and creates no partner", async () => {
    await submitApplication(db.as(), form(), meta(), T0);
    const [app] = await listApplications(db.as());
    await refuseApplication(db.as(), { id: app.id, note: "Hors périmètre", decidedBy: "staff:logistics" }, T0);
    expect(db.tables.partnerApplication[0]).toMatchObject({ status: "REFUSED", decisionNote: "Hors périmètre", decidedBy: "staff:logistics" });
    expect(db.tables.partner).toHaveLength(0);
    expect(await listApplications(db.as(), { status: "PENDING" })).toHaveLength(0);
    expect(await listApplications(db.as(), { status: "REFUSED" })).toHaveLength(1);
  });
});
