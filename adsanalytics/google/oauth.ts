import type { AdsConfig, MerchantOauthConfig } from "@/adsanalytics/config";

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
/** Refresh a little early so a long backfill never runs into a mid-flight expiry. */
const EXPIRY_SAFETY_MS = 60_000;
/** Google's token endpoint has short outages (HTTP 500 "internal_failure" on 2026-12-28). */
const MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 2_000;

type CachedToken = { accessToken: string; expiresAtMs: number };

const cache = new Map<string, CachedToken>();

export class GoogleAuthError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`Google OAuth token request failed (HTTP ${status}): ${body}`);
    this.name = "GoogleAuthError";
    this.status = status;
  }
}

type OAuthLike = Pick<AdsConfig, "clientId" | "clientSecret" | "refreshToken"> | MerchantOauthConfig;

function isTemporary(status: number): boolean {
  return status === 429 || status >= 500;
}

/** POST to the token endpoint; retries outages and network errors, never a refusal (4xx). */
async function requestToken(body: string, baseMs: number): Promise<{ status: number; text: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= MAX_ATTEMPTS;
    try {
      const res = await fetch(TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      const text = await res.text();
      if (res.ok) return { status: res.status, text };
      if (last || !isTemporary(res.status)) throw new GoogleAuthError(res.status, text.slice(0, 500));
    } catch (err) {
      if (last || err instanceof GoogleAuthError) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, baseMs * 2 ** (attempt - 1)));
  }
}

export async function getAccessTokenForOAuth(config: OAuthLike, retryBaseMs = RETRY_BASE_MS): Promise<string> {
  const cacheKey = `${config.clientId}:${config.refreshToken.slice(-12)}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) return cached.accessToken;

  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
    grant_type: "refresh_token",
  });

  const { status, text } = await requestToken(body.toString(), retryBaseMs);

  const parsed = JSON.parse(text) as { access_token?: string; expires_in?: number };
  if (!parsed.access_token) throw new GoogleAuthError(status, "response had no access_token");

  const ttlMs = (parsed.expires_in ?? 3600) * 1000;
  cache.set(cacheKey, {
    accessToken: parsed.access_token,
    expiresAtMs: Date.now() + Math.max(ttlMs - EXPIRY_SAFETY_MS, 0),
  });

  return parsed.access_token;
}

export async function getAccessToken(config: AdsConfig): Promise<string> {
  return getAccessTokenForOAuth(config);
}

export function clearTokenCache(): void {
  cache.clear();
}
