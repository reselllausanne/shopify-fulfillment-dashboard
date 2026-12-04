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
