import { jwtVerify, SignJWT } from "jose";
import type { NextRequest } from "next/server";

/**
 * Signed partner session cookie (JWT, HS256). Token primitives only, no database: the proxy imports this file.
 * `getPartnerSession` in partnerAuth.ts adds the server-side checks that accounts need.
 *
 * Two kinds of session share the cookie:
 *  - quick access (partner key + access code): partnerId, partnerKey, role "partner";
 *  - account login (email + password): the same fields plus userId, userRole (OWNER | MEMBER) and `sv`, the
 *    user's session version at login. `role` stays "partner" so every existing portal route keeps working.
 */

export type PartnerSession = {
  partnerId: string;
  partnerKey: string;
  role: string;
  /** Account sessions only. */
  userId?: string;
  userRole?: "OWNER" | "MEMBER";
  sessionVersion?: number;
  /** Set by getPartnerSession for account sessions: the active deposit agreement was not accepted yet (closes nothing). */
  termsPending?: boolean;
};

const COOKIE_NAME = "partner_auth";

/** Same server-side signing as other cookies; partners never type this. */
const DEV_FALLBACK_SIGNING_KEY = "partner-portal-local-dev-only-not-for-production";

function resolvePartnerSigningKeyBytes(): Uint8Array {
  const raw =
    process.env.PARTNER_JWT_SECRET ||
    process.env.JWT_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.SESSION_SECRET;
  const trimmed = raw?.trim();
  if (trimmed && trimmed.length >= 8) {
    return new TextEncoder().encode(trimmed);
  }
  if (trimmed) {
    throw new Error("Signing secret must be at least 8 characters");
  }
  if (process.env.NODE_ENV !== "production") {
    return new TextEncoder().encode(DEV_FALLBACK_SIGNING_KEY);
  }
  const err = new Error("PARTNER_SIGNING_NOT_CONFIGURED") as Error & { code?: string };
  err.code = "PARTNER_SIGNING_NOT_CONFIGURED";
  throw err;
}

/** Account sessions last 7 days; quick-access sessions keep their 30 days. */
export const PARTNER_ACCOUNT_SESSION_SECONDS = 7 * 24 * 60 * 60;

export async function createPartnerToken(payload: PartnerSession, options: { expiresIn?: string } = {}) {
  const secret = resolvePartnerSigningKeyBytes();
  const claims: Record<string, unknown> = {
    partnerId: payload.partnerId,
    partnerKey: payload.partnerKey,
    role: payload.role,
  };
  if (payload.userId) {
    claims.userId = payload.userId;
    claims.userRole = payload.userRole === "MEMBER" ? "MEMBER" : "OWNER";
    claims.sv = payload.sessionVersion ?? 0;
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "30d")
    .sign(secret);
}

/** Cookie signature and expiry only: no database. Account sessions are NOT checked against their user here. */
export async function getPartnerSessionClaims(req: NextRequest): Promise<PartnerSession | null> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  if (!token) return null;
  try {
    const secret = resolvePartnerSigningKeyBytes();
    const { payload } = await jwtVerify(token, secret);
    if (!payload?.partnerId || !payload?.partnerKey) return null;
    const session: PartnerSession = {
      partnerId: String(payload.partnerId),
      partnerKey: String(payload.partnerKey),
      role: String(payload.role ?? "partner"),
    };
    if (payload.userId) {
      session.userId = String(payload.userId);
      session.userRole = payload.userRole === "MEMBER" ? "MEMBER" : "OWNER";
      session.sessionVersion = Number.isInteger(payload.sv) ? Number(payload.sv) : undefined;
    }
    return session;
  } catch {
    return null;
  }
}

export const partnerAuthCookieName = COOKIE_NAME;
