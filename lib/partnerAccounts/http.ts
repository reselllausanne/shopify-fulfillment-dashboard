import { NextResponse, type NextRequest } from "next/server";
import { PARTNER_ACCOUNT_SESSION_SECONDS, createPartnerToken, getPartnerSession, partnerAuthCookieName } from "@/app/lib/partnerAuth";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { AccountError, forbidden, isAccountError } from "./errors";
import type { SessionUser } from "./types";

/** Shared plumbing of the partner-account routes: one envelope, one way to read a body, one way to check who calls. */

const NO_STORE = { "Cache-Control": "no-store" };

export function okJson(data: unknown, status = 200): NextResponse {
  return NextResponse.json({ ok: true, data }, { status, headers: NO_STORE });
}

export function errorJson(err: unknown, route: string): NextResponse {
  if (isAccountError(err)) {
    const headers: Record<string, string> = { ...NO_STORE };
    const retry = err.details?.retryAfterSeconds;
    if (err.status === 429 && typeof retry === "number") headers["Retry-After"] = String(retry);
    return NextResponse.json({ ok: false, error: { code: err.code, message: err.message, details: err.details } }, { status: err.status, headers });
  }
  // Unexpected: log the route and the message only (never the body, never a token), answer generically.
  console.error(`[partner-accounts] ${route}:`, (err as Error)?.message ?? err);
  return NextResponse.json(
    { ok: false, error: { code: "INTERNAL", message: "Une erreur est survenue. Réessayez dans un instant.", details: null } },
    { status: 500, headers: NO_STORE }
  );
}

const MAX_BODY_CHARS = 64_000;

export async function readJson(req: NextRequest | Request): Promise<Record<string, any>> {
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_CHARS) throw new AccountError("BODY_TOO_LARGE", "Requête trop volumineuse.", 413);
    const parsed = JSON.parse(text || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    if (isAccountError(err)) throw err;
    throw new AccountError("INVALID_JSON", "Requête invalide.", 400);
  }
}

/**
 * The signed-in account user. The partner and the role come from the verified session only; no route reads a
 * partner id or a role from the request.
 */
export async function requirePortalUser(
  req: NextRequest,
  options: { owner?: boolean; allowTermsPending?: boolean } = {}
): Promise<SessionUser> {
  const session = await getPartnerSession(req, { allowTermsPending: options.allowTermsPending });
  if (!session) throw new AccountError("UNAUTHORIZED", "Connexion requise.", 401);
  if (!session.userId) {
    throw new AccountError("ACCOUNT_REQUIRED", "Cette rubrique est disponible avec un compte (adresse e-mail et mot de passe).", 403);
  }
  const actor: SessionUser = {
    partnerId: session.partnerId,
    partnerKey: session.partnerKey,
    userId: session.userId,
    userRole: session.userRole === "MEMBER" ? "MEMBER" : "OWNER",
  };
  if (options.owner && actor.userRole !== "OWNER") throw forbidden();
  return actor;
}

/** Staff (admin or logistics), same cookie as the other staff screens. Returns the label recorded as the author. */
export async function requireStaff(req: NextRequest): Promise<string> {
  const role = await getStaffRoleFromRequest(req);
  if (!role) throw new AccountError("UNAUTHORIZED", "Connexion requise.", 401);
  return `staff:${role}`;
}

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

/** Signs an account session (7 days) and sets the cookie on the response. */
export async function setAccountSession(
  res: NextResponse,
  session: { partnerId: string; partnerKey: string; userId: string; userRole: "OWNER" | "MEMBER"; sessionVersion: number }
): Promise<void> {
  const token = await createPartnerToken(
    {
      partnerId: session.partnerId,
      partnerKey: session.partnerKey,
      role: "partner",
      userId: session.userId,
      userRole: session.userRole,
      sessionVersion: session.sessionVersion,
    },
    { expiresIn: `${PARTNER_ACCOUNT_SESSION_SECONDS}s` }
  );
  res.cookies.set(partnerAuthCookieName, token, cookieOptions(PARTNER_ACCOUNT_SESSION_SECONDS));
}
