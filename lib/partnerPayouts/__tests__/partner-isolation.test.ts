import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Partner A must never read partner B's ledger, statements, sales or bank details.
 * The database is faked at the query level: it records every statement with its bound values and answers
 * from a two-partner world, honouring the owner filter ONLY when the statement carries one. A route that
 * forgot the filter would hand B's rows to A and fail here.
 */

const A = "partner-A";
const B = "partner-B";

type Call = { text: string; values: unknown[] };
const calls: Call[] = [];

const world = {
  names: { [A]: "Sneakers A", [B]: "Boutique B" } as Record<string, string>,
  payouts: [
    { id: "payA", partnerId: A, statementNumber: "2026-000001", status: "PAID", amountRappen: 10000 },
    { id: "payB", partnerId: B, statementNumber: "2026-000002", status: "PAID", amountRappen: 99900 },
    { id: "draftA", partnerId: A, statementNumber: "2026-000003", status: "DRAFT", amountRappen: 5000 },
  ],
  sales: [
    { id: "sA", partnerId: A, orderRef: "#A1", salePriceRappen: 10000 },
    { id: "sB", partnerId: B, orderRef: "#B1", salePriceRappen: 99900 },
  ],
};

function textOf(first: any, rest: any[]): Call {
  if (Array.isArray(first) && "raw" in first) {
    return { text: first.reduce((acc: string, s: string, i: number) => acc + s + (i < rest.length ? `$${i + 1}` : ""), ""), values: rest };
  }
  return { text: String(first.text ?? first.sql), values: first.values ?? [] };
}

function respond({ text, values }: Call): any[] {
  const owner = (partnerId: string) => values.includes(partnerId);
  if (/SELECT "id"(, "name")? FROM "Partner" WHERE "id"/.test(text)) return [{ id: values[0], name: world.names[String(values[0])] }];
  if (/SELECT "name" FROM "Partner"/.test(text)) return [{ name: world.names[String(values[0])] }];
  if (/FROM "PartnerPayout" p JOIN "Partner" pa/.test(text)) {
    const p = world.payouts.find((x) => x.id === values[0]);
    if (!p) return [];
    // The scope exists only if the statement filters on the owner; then it must bind the same partner.
    if (/p\."partnerId" = \$/.test(text) && !values.slice(1).includes(p.partnerId)) return [];
    if (/p\."status" IN \('APPROVED', 'SENT', 'PAID'\)/.test(text) && p.status === "DRAFT") return [];
    return [{ ...p, partnerName: world.names[p.partnerId], partnerKey: "K", createdAt: new Date(), periodEnd: new Date(), ibanSnapshot: "CH9300762011623852957", holderSnapshot: "H", bankReference: null, paidAt: null }];
  }
  if (/FROM "PartnerPayoutLine" l JOIN "PartnerLedgerEntry" e/.test(text)) return [];
  if (/FROM "PartnerPayout"\s+WHERE "partnerId"/.test(text) && /SELECT "id", "statementNumber"/.test(text)) {
    return world.payouts.filter((p) => owner(p.partnerId) && p.status !== "DRAFT").map((p) => ({ ...p, periodEnd: new Date(), createdAt: new Date(), paidAt: null }));
  }
  if (/SELECT count\(\*\)::int AS "n" FROM "PartnerPayout"/.test(text)) return [{ n: world.payouts.filter((p) => owner(p.partnerId) && p.status !== "DRAFT").length }];
  if (/SELECT count\(\*\)::int AS "n" FROM "PartnerLedgerEntry"/.test(text)) return [{ n: world.sales.filter((s) => owner(s.partnerId)).length }];
  if (/FROM "PartnerLedgerEntry" s\s+WHERE s\."partnerId"/.test(text)) {
    return world.sales.filter((s) => owner(s.partnerId)).map((s) => ({ ...s, occurredAt: new Date(), amountRappen: s.salePriceRappen, sale: s.salePriceRappen, availableAt: new Date(), commission: "0", fees: "0", returned: "0", payoutStatus: null, statementNumber: null, isReturned: false }));
  }
  if (/SELECT coalesce\(sum\("amountRappen"\), 0\)::text AS "total" FROM "PartnerLedgerEntry"/.test(text)) return [{ total: "0" }];
  if (/SELECT coalesce\(sum\(e\."amountRappen"\), 0\)::text AS "total"/.test(text)) return [{ total: "0", n: 0 }];
  return [];
}

function makeDb() {
  const db: any = {
    $queryRaw: async (first: any, ...rest: any[]) => {
      const call = textOf(first, rest);
      calls.push(call);
      return respond(call);
    },
    $executeRaw: async (first: any, ...rest: any[]) => {
      calls.push(textOf(first, rest));
      return 1;
    },
    $transaction: async (fn: any) => fn(db),
  };
  return db;
}

let session: { partnerId: string; partnerKey: string; role: string } | null = { partnerId: A, partnerKey: "AKEY", role: "partner" };

vi.mock("@/app/lib/partnerAuth", () => ({ getPartnerSession: async () => session }));
vi.mock("@/lib/warehouse/db", async (orig) => {
  const real = await orig<typeof import("@/lib/warehouse/db")>();
  return { ...real, getWarehouseDb: async () => fakeDb };
});

let fakeDb: any;
const ENV_KEYS = ["PARTNER_PAYOUTS", "WAREHOUSE_MODULE_ENABLED", "WAREHOUSE_PARTNER_ALLOWLIST"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  calls.length = 0;
  fakeDb = makeDb();
  session = { partnerId: A, partnerKey: "AKEY", role: "partner" };
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.PARTNER_PAYOUTS = "1";
  process.env.WAREHOUSE_MODULE_ENABLED = "1";
  process.env.WAREHOUSE_PARTNER_ALLOWLIST = "*";
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function call(method: string, path: string, opts: { query?: string; body?: unknown } = {}) {
  const { handlePartnerPayoutRequest } = await import("../api/partner");
  const req = new NextRequest(`http://localhost/api/partners/payouts/${path}${opts.query ? `?${opts.query}` : ""}`, {
    method,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    headers: { "content-type": "application/json" },
  });
  const res = await handlePartnerPayoutRequest(req, path.split("/"), { notifier: async () => undefined });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, json: type.includes("json") ? await res.json() : null, text: type.includes("json") ? "" : await res.text() };
}

const bound = () => calls.flatMap((c) => c.values.map(String));

describe("partner payouts API: isolation between depositors", () => {
  it("A reads his own statement", async () => {
    const r = await call("GET", "statements/payA/html");
    expect(r.status).toBe(200);
    expect(r.text).toContain("2026-000001");
  });

  it("A cannot read B's statement, as html or csv: not found, nothing leaks", async () => {
    for (const kind of ["html", "csv"]) {
      const r = await call("GET", `statements/payB/${kind}`);
      expect(r.status).toBe(404);
      expect(r.json.ok).toBe(false);
      expect(JSON.stringify(r.json)).not.toContain("2026-000002");
      expect(JSON.stringify(r.json)).not.toContain("99900");
    }
  });

  it("a draft payout (even his own) is not a statement for the partner", async () => {
    expect((await call("GET", "statements/draftA/html")).status).toBe(404);
  });

  it("the statement list holds only A's committed payouts", async () => {
    const r = await call("GET", "statements");
    expect(r.status).toBe(200);
    expect(r.json.data.items.map((i: any) => i.id)).toEqual(["payA"]);
    expect(r.json.data.total).toBe(1);
  });

  it("the sale lines hold only A's sales", async () => {
    const r = await call("GET", "sales");
    expect(r.json.data.items.map((i: any) => i.orderRef)).toEqual(["#A1"]);
    expect(JSON.stringify(r.json)).not.toContain("#B1");
  });

  it("a partner id in the query string or in the body is ignored", async () => {
    await call("GET", "balance", { query: `partnerId=${B}&partner=${B}&owner=${B}` });
    await call("GET", "sales", { query: `partnerId=${B}` });
    await call("GET", "statements", { query: `partnerId=${B}` });
    await call("GET", "account/csv", { query: `partnerId=${B}` });
    await call("POST", "profile", { body: { partnerId: B, partner: B, accountHolder: "X", iban: "CH93 0076 2011 6238 5295 7", addressLine1: "Rue 1", postalCode: "1000", city: "Lausanne", country: "CH" } });
    expect(calls.length).toBeGreaterThan(5);
    expect(bound()).not.toContain(B);
    expect(bound()).toContain(A);
  });

  it("every statement that touches depositor data binds the session partner", async () => {
    for (const path of ["balance", "statements", "sales", "profile", "account/html", "statements/payA/csv"]) {
      calls.length = 0;
      await call("GET", path);
      const touching = calls.filter((c) => /"Partner(Ledger|Payout|PayoutProfile|PayoutLine)?"|"PartnerLedgerEntry"|"WarehouseDepositAgreement"/.test(c.text));
      expect(touching.length, path).toBeGreaterThan(0);
      for (const c of touching) {
        if (/"PartnerPayoutLine" l JOIN "PartnerLedgerEntry" e/.test(c.text)) continue; // scoped through its payout, which was checked first
        expect(c.values.map(String), `${path}: ${c.text.slice(0, 90)}`).toContain(A);
      }
    }
  });

  it("the bank form can only write A's profile", async () => {
    await call("POST", "profile", { body: { partnerId: B, accountHolder: "Pirate", iban: "DE89 3704 0044 0532 0130 00", addressLine1: "Rue 1", postalCode: "1000", city: "Lausanne", country: "CH" } });
    const writes = calls.filter((c) => /INSERT INTO "PartnerPayoutProfile"|UPDATE "PartnerPayoutProfile"/.test(c.text));
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) {
      expect(w.values).toContain(A);
      expect(w.values).not.toContain(B);
    }
  });

  it("no session: nothing is answered, nothing is read", async () => {
    session = null;
    const r = await call("GET", "statements/payA/html");
    expect(r.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("no partner can reach the staff area through this API: unknown route", async () => {
    expect((await call("GET", "summary")).status).toBe(404);
    expect((await call("POST", "payouts/build")).status).toBe(404);
    expect((await call("POST", "adjustments", { body: { partnerId: A, amountRappen: 100000, note: "x" } })).status).toBe(404);
  });

  it("flag off: the area is closed, the menu question is answered without data", async () => {
    process.env.PARTNER_PAYOUTS = "0";
    const closed = await call("GET", "balance");
    expect(closed.status).toBe(404);
    const status = await call("GET", "status");
    expect(status.json).toMatchObject({ ok: true, data: { enabled: false } });
    expect(calls).toEqual([]);
  });

  it("flag on: the menu question says yes", async () => {
    const status = await call("GET", "status");
    expect(status.json.data.enabled).toBe(true);
  });
});

describe("statement loaders: the scope is part of the query", () => {
  it("loadPayoutStatement refuses a payout of another partner, whoever asks with a session", async () => {
    const { loadPayoutStatement } = await import("../statementsDb");
    await expect(loadPayoutStatement(fakeDb, "payB", { partnerId: A, visibleToPartner: true })).rejects.toMatchObject({ status: 404 });
    await expect(loadPayoutStatement(fakeDb, "payA", { partnerId: A, visibleToPartner: true })).resolves.toMatchObject({ header: { statementNumber: "2026-000001" } });
    // staff (no partner scope) can read any statement
    await expect(loadPayoutStatement(fakeDb, "payB")).resolves.toMatchObject({ header: { statementNumber: "2026-000002" } });
  });

  it("account statements are built from the asked partner only", async () => {
    const { loadAccountStatement } = await import("../statementsDb");
    calls.length = 0;
    const s = await loadAccountStatement(fakeDb, A, { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-12-31T00:00:00Z") });
    expect(s.partnerName).toBe("Sneakers A");
    expect(bound()).not.toContain(B);
  });
});
