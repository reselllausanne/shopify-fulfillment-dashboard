import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  upsert: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  createPartnerToken: vi.fn(async (_payload: unknown) => "signed-token"),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: { partner: { findMany: mocks.findMany, upsert: mocks.upsert, create: mocks.create, update: mocks.update } },
}));
vi.mock("@/app/lib/partnerAuth", () => ({
  createPartnerToken: mocks.createPartnerToken,
  partnerAuthCookieName: "partner_auth",
}));

import { POST } from "./route";
import { resetQuickLoginThrottle } from "@/app/lib/partnerQuickLogin";

const CODE = "unit-test-code-1";
const ENV_KEYS = ["PARTNER_ACCESS_CODE", "PARTNER_ACCESS_SCL", "PARTNER_ACCESS_NER", "PARTNER_QUICK_UPSERT"];
let saved: Record<string, string | undefined> = {};

function call(body: Record<string, unknown>, ip = "203.0.113.7") {
  return POST(
    new Request("http://localhost/api/partners/auth/quick", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify(body),
    })
  );
}

function noWrites() {
  expect(mocks.upsert).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  vi.clearAllMocks();
  mocks.findMany.mockResolvedValue([]);
  resetQuickLoginThrottle();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe("partner quick login: an access code is mandatory", () => {
  it("refuses the key alone when no access code is configured (401, generic, no DB read)", async () => {
    mocks.findMany.mockResolvedValue([{ id: "p1", key: "SCL", active: true }]);
    const res = await call({ partnerKey: "SCL" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "Invalid credentials" });
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(mocks.findMany).not.toHaveBeenCalled();
    noWrites();
  });

  it("refuses even a supplied code when none is configured for that key", async () => {
    const res = await call({ partnerKey: "SCL", accessCode: CODE });
    expect(res.status).toBe(401);
    expect(mocks.createPartnerToken).not.toHaveBeenCalled();
  });

  it("refuses a missing or wrong code when one is configured", async () => {
    process.env.PARTNER_ACCESS_SCL = CODE;
    mocks.findMany.mockResolvedValue([{ id: "p1", key: "SCL", active: true }]);
    expect((await call({ partnerKey: "SCL" })).status).toBe(401);
    expect((await call({ partnerKey: "SCL", accessCode: "wrong" })).status).toBe(401);
    expect(mocks.createPartnerToken).not.toHaveBeenCalled();
  });

  it("accepts the right per-partner code, case-insensitively on the key, and signs the canonical key", async () => {
    process.env.PARTNER_ACCESS_SCL = CODE;
    mocks.findMany.mockResolvedValue([{ id: "p1", key: "SCL", active: true }]);
    const res = await call({ partnerKey: "scl", accessCode: ` ${CODE} ` });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, partnerId: "p1", partnerKey: "SCL" });
    expect(res.headers.get("set-cookie")).toContain("partner_auth=signed-token");
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { key: { equals: "scl", mode: "insensitive" } } }));
    expect(mocks.createPartnerToken).toHaveBeenCalledWith({ partnerId: "p1", partnerKey: "SCL", role: "partner" });
    noWrites();
  });

  it("honours the global code only when it is explicitly set", async () => {
    process.env.PARTNER_ACCESS_CODE = CODE;
    mocks.findMany.mockResolvedValue([{ id: "p1", key: "SCL", active: true }]);
    expect((await call({ partnerKey: "SCL", accessCode: CODE })).status).toBe(200);
    expect((await call({ partnerKey: "SCL", accessCode: "wrong" }, "198.51.100.1")).status).toBe(401);
    // A per-partner code wins over the global one.
    process.env.PARTNER_ACCESS_SCL = "another-code-2";
    expect((await call({ partnerKey: "SCL", accessCode: CODE }, "198.51.100.2")).status).toBe(401);
    expect((await call({ partnerKey: "SCL", accessCode: "another-code-2" }, "198.51.100.3")).status).toBe(200);
  });

  it("ignores an empty global code", async () => {
    process.env.PARTNER_ACCESS_CODE = "   ";
    expect((await call({ partnerKey: "SCL" })).status).toBe(401);
    expect((await call({ partnerKey: "SCL", accessCode: "   " }, "198.51.100.9")).status).toBe(401);
  });
});

describe("partner quick login: the partner row is only read", () => {
  beforeEach(() => {
    process.env.PARTNER_ACCESS_SCL = CODE;
  });

  it("refuses a disabled partner and does not re-enable it", async () => {
    mocks.findMany.mockResolvedValue([{ id: "p1", key: "SCL", active: false }]);
    const res = await call({ partnerKey: "SCL", accessCode: CODE });
    expect(res.status).toBe(401);
    expect(mocks.createPartnerToken).not.toHaveBeenCalled();
    noWrites();
  });

  it("never creates a partner that does not exist (401)", async () => {
    process.env.PARTNER_QUICK_UPSERT = "1";
    mocks.findMany.mockResolvedValue([]);
    const res = await call({ partnerKey: "SCL", accessCode: CODE });
    expect(res.status).toBe(401);
    noWrites();
  });

  it("resolves ONE canonical row among case duplicates (the upper-case key wins)", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "low", key: "scl", active: true },
      { id: "up", key: "SCL", active: true },
    ]);
    const res = await call({ partnerKey: "Scl", accessCode: CODE });
    expect(res.status).toBe(200);
    expect(mocks.createPartnerToken).toHaveBeenCalledWith({ partnerId: "up", partnerKey: "SCL", role: "partner" });
  });

  it("a disabled canonical row is not bypassed by an active lower-case duplicate", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "low", key: "scl", active: true },
      { id: "up", key: "SCL", active: false },
    ]);
    expect((await call({ partnerKey: "scl", accessCode: CODE })).status).toBe(401);
    expect(mocks.createPartnerToken).not.toHaveBeenCalled();
  });

  it("logs into the upper-case row when duplicates are all active (the canonical row; duplicates are merged into it)", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "up", key: "SCL", active: true },
      { id: "low", key: "scl", active: true },
    ]);
    expect((await call({ partnerKey: "scl", accessCode: CODE })).status).toBe(200);
    expect(mocks.createPartnerToken).toHaveBeenCalledWith({ partnerId: "up", partnerKey: "SCL", role: "partner" });
  });

  it("keeps the 400s for a missing or malformed key", async () => {
    expect((await call({})).status).toBe(400);
    expect((await call({ partnerKey: "a b" })).status).toBe(400);
  });
});

describe("partner quick login: rate limit", () => {
  beforeEach(() => {
    process.env.PARTNER_ACCESS_SCL = CODE;
    mocks.findMany.mockResolvedValue([{ id: "p1", key: "SCL", active: true }]);
  });

  it("answers 429 after 5 failures for the same IP + key, even with the right code, with Retry-After", async () => {
    for (let i = 0; i < 5; i += 1) expect((await call({ partnerKey: "SCL", accessCode: "wrong" })).status).toBe(401);
    const blocked = await call({ partnerKey: "scl", accessCode: CODE });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(mocks.createPartnerToken).not.toHaveBeenCalled();
  });

  it("does not block another IP or another key", async () => {
    process.env.PARTNER_ACCESS_NER = CODE;
    for (let i = 0; i < 5; i += 1) await call({ partnerKey: "SCL", accessCode: "wrong" });
    expect((await call({ partnerKey: "SCL", accessCode: CODE }, "198.51.100.50")).status).toBe(200);
    mocks.findMany.mockResolvedValue([{ id: "p2", key: "NER", active: true }]);
    expect((await call({ partnerKey: "NER", accessCode: CODE })).status).toBe(200);
  });

  it("a successful sign-in clears the failure counter", async () => {
    for (let i = 0; i < 4; i += 1) await call({ partnerKey: "SCL", accessCode: "wrong" });
    expect((await call({ partnerKey: "SCL", accessCode: CODE })).status).toBe(200);
    for (let i = 0; i < 4; i += 1) expect((await call({ partnerKey: "SCL", accessCode: "wrong" })).status).toBe(401);
  });

  it("counts attempts on a key that has no configured code too", async () => {
    for (let i = 0; i < 5; i += 1) expect((await call({ partnerKey: "ZZZ" })).status).toBe(401);
    expect((await call({ partnerKey: "ZZZ" })).status).toBe(429);
  });
});
