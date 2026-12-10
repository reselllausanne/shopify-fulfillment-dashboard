/**
 * Public address of the partner portal, for the links in emails. Environment only: the Host header of a request
 * is client-supplied, and a password-reset link built from it could be pointed at someone else's site.
 * `fallbackOrigin` is for staff-initiated mails (the staff member is authenticated) and local development.
 */
function normalize(raw: string | null | undefined): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return `${url.origin}${url.pathname}`.replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function resolvePortalBaseUrl(fallbackOrigin?: string | null): string | null {
  return (
    normalize(process.env.PARTNER_PORTAL_BASE_URL) ||
    normalize(process.env.RETURNS_PUBLIC_BASE_URL) ||
    normalize(process.env.APP_BASE_URL) ||
    normalize(process.env.NEXT_PUBLIC_BASE_URL) ||
    normalize(fallbackOrigin)
  );
}

export function setPasswordLink(baseUrl: string, rawToken: string): string {
  return `${baseUrl}/partners/set-password?token=${encodeURIComponent(rawToken)}`;
}
