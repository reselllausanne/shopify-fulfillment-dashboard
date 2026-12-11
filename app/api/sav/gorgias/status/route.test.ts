import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.fn();
vi.mock("@/app/lib/opsActor", () => ({ getOpsRoleFromRequest: () => role() }));

import { GET } from "./route";

const get = (qs = "") => GET(new NextRequest(`https://example.test/api/sav/gorgias/status${qs}`));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const configure = () => {
  vi.stubEnv("GORGIAS_DOMAIN", "acme");
  vi.stubEnv("GORGIAS_USER_EMAIL", "agent@example.com");
  vi.stubEnv("GORGIAS_API_KEY", "k-secret-123");
};

beforeEach(() => {
  role.mockReset().mockResolvedValue("sav");
  for (const name of ["GORGIAS_DOMAIN", "GORGIAS_USER_EMAIL", "GORGIAS_EMAIL", "GORGIAS_API_KEY", "SAV_ACTIONS_ENABLED"]) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/sav/gorgias/status", () => {
  it("refuses a visitor who is not signed in", async () => {
    role.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it("names the missing variables and never calls Gorgias while it is not wired, even when asked to check", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("GORGIAS_DOMAIN", "acme");
    const res = await get("?check=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, role: "sav", configured: false, missing: ["GORGIAS_USER_EMAIL", "GORGIAS_API_KEY"], invalid: [], domain: "acme", writesEnabled: false, check: null });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads the account only on demand, by GET, and never answers with the key", async () => {
    const fetch = vi.fn(async () => json(200, { domain: "acme", status: { status: "active" } }));
    vi.stubGlobal("fetch", fetch);
    configure();
    expect(await (await get()).json()).toMatchObject({ configured: true, missing: [], check: null, writesEnabled: false, savActionsEnabled: false });
    expect(fetch).not.toHaveBeenCalled();

    const text = await (await get("?check=1")).text();
    expect(JSON.parse(text)).toMatchObject({ configured: true, check: { ok: true, account: { domain: "acme", status: "active" } } });
    expect(text).not.toContain("k-secret-123");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://acme.gorgias.com/api/account");
    expect(init.method).toBe("GET");
  });

  it("says when Gorgias refuses the key, and when sending is switched on", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(401, { error: { msg: "Invalid credentials" } })));
    configure();
    vi.stubEnv("SAV_ACTIONS_ENABLED", "1");
    const body = await (await get("?check=1")).json();
    expect(body.writesEnabled).toBe(true);
    expect(body.check.ok).toBe(false);
    expect(body.check.error).toContain("401");
  });
});
