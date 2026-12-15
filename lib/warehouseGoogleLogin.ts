/**
 * Google sign-in for the warehouse desk. Uses the Cloud OAuth client already configured
 * (WAREHOUSE_GOOGLE_CLIENT_ID, or the existing GOOGLE_ADS_CLIENT_ID). The HTTP calls stay
 * outside lib/warehouse.
 */

export type GoogleClient = { clientId: string; clientSecret: string };

export function googleClientFromEnv(env: NodeJS.ProcessEnv = process.env): GoogleClient | null {
  const clientId = (env.WAREHOUSE_GOOGLE_CLIENT_ID || env.GOOGLE_ADS_CLIENT_ID || "").trim();
  const clientSecret = (env.WAREHOUSE_GOOGLE_CLIENT_SECRET || env.GOOGLE_ADS_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/**
 * Public address the browser sees. Behind the reverse proxy the app only sees its own listen address
 * (http://localhost:3000), so `req.nextUrl.origin` is wrong on the server: Google would send the person back to
 * localhost. The server environment wins (not client-controlled), then the proxy's forwarded host, then the
 * request's own origin (local development).
 */
export function publicOrigin(
  input: { origin: string; forwardedHost?: string | null; forwardedProto?: string | null },
  env: NodeJS.ProcessEnv = process.env
): string {
  const clean = (raw: string | null | undefined) => {
    const value = String(raw ?? "").trim();
    if (!value) return null;
    try {
      return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).origin;
    } catch {
      return null;
    }
  };
  const fromEnv = clean(env.WAREHOUSE_PUBLIC_BASE_URL) || clean(env.NEXT_PUBLIC_BASE_URL);
  if (fromEnv) return fromEnv;
  const host = String(input.forwardedHost ?? "").split(",")[0].trim();
  if (host) {
    const proto = String(input.forwardedProto ?? "").split(",")[0].trim() || "https";
    const fromProxy = clean(`${/^https?$/i.test(proto) ? proto : "https"}://${host}`);
    if (fromProxy) return fromProxy;
  }
  return input.origin;
}

/** Only a path inside the warehouse UI. Anything else goes back to the warehouse home. */
export function safeWarehouseNext(raw: string | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value.startsWith("/warehouse") || value.startsWith("//") || value.includes("\\") || value.includes("\n")) return "/warehouse";
  return value.slice(0, 300);
}

export function googleAuthUrl(input: { clientId: string; redirectUri: string; state: string }): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", input.state);
  url.searchParams.set("prompt", "select_account");
  url.searchParams.set("access_type", "online");
  return url.toString();
}

export async function googleProfileFromCode(input: { client: GoogleClient; code: string; redirectUri: string }): Promise<{ email: string; name: string }> {
  const body = new URLSearchParams({
    code: input.code,
    client_id: input.client.clientId,
    client_secret: input.client.clientSecret,
    redirect_uri: input.redirectUri,
    grant_type: "authorization_code",
  });
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const tokenText = await tokenRes.text();
  if (!tokenRes.ok) throw new Error(`token ${tokenRes.status}`);
  const token = JSON.parse(tokenText) as { access_token?: string };
  if (!token.access_token) throw new Error("token empty");
  const infoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { authorization: `Bearer ${token.access_token}` },
  });
  const infoText = await infoRes.text();
  if (!infoRes.ok) throw new Error(`userinfo ${infoRes.status}`);
  const info = JSON.parse(infoText) as { email?: string; name?: string; email_verified?: boolean };
  if (!info.email || info.email_verified === false) throw new Error("email");
  return { email: info.email, name: info.name || info.email };
}
