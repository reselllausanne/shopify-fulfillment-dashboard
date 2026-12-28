import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTokenCache, getAccessTokenForOAuth, GoogleAuthError } from "@/adsanalytics/google/oauth";

const CONFIG = { clientId: "id", clientSecret: "secret", refreshToken: "refresh-token-for-tests" };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe("getAccessTokenForOAuth", () => {
  beforeEach(() => clearTokenCache());
  afterEach(() => vi.unstubAllGlobals());

  it("tries again when Google's token endpoint is down, then returns the token", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer(500, { error: "internal_failure" }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(answer(200, { access_token: "tok", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getAccessTokenForOAuth(CONFIG, 1)).resolves.toBe("tok");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not insist when Google refuses the sign-in", async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(400, { error: "invalid_grant" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getAccessTokenForOAuth(CONFIG, 1)).rejects.toBeInstanceOf(GoogleAuthError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up with the real error after four outages in a row", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => answer(500, { error: "internal_failure" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(getAccessTokenForOAuth(CONFIG, 1)).rejects.toThrow(/HTTP 500/);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
