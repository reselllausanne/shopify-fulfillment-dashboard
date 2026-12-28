import type { NextRequest } from "next/server";
import { getPartnerSessionClaims, type PartnerSession } from "./partnerJwt";

export {
  PARTNER_ACCOUNT_SESSION_SECONDS,
  createPartnerToken,
  getPartnerSessionClaims,
  partnerAuthCookieName,
  type PartnerSession,
} from "./partnerJwt";

/**
 * The partner session of a request, or null.
 *
 * Quick-access sessions (no userId) are returned as they always were. Account sessions (email + password) are
 * checked against the database: the user must still exist and be active, the cookie's session version must be the
 * user's current one (a password change signs every other session out) and the partner must be active.
 * An agreement that was not accepted closes nothing (Théo, 2026-12-28: a depositor sets his prices without having
 * accepted anything); `termsPending` is only information. A failing check is a refusal, never a pass.
 */
export async function getPartnerSession(req: NextRequest): Promise<PartnerSession | null> {
  const claims = await getPartnerSessionClaims(req);
  if (!claims || !claims.userId) return claims;
  try {
    const { verifyUserSession } = await import("@/lib/partnerAccounts/sessionCheck");
    const verdict = await verifyUserSession({
      partnerId: claims.partnerId,
      userId: claims.userId,
      sessionVersion: claims.sessionVersion ?? null,
    });
    if (!verdict.ok) return null;
    return { ...claims, userRole: verdict.userRole, termsPending: verdict.termsPending };
  } catch (err) {
    console.error("[PARTNER_AUTH] session check failed:", (err as Error)?.message ?? err);
    return null;
  }
}

export function isPartnerRoleAllowed(
  role: unknown,
  allowed: ReadonlyArray<string> = ["partner", "manager", "admin"]
): boolean {
  const value = String(role ?? "")
    .trim()
    .toLowerCase();
  if (!value) return false;
  return allowed.some((entry) => String(entry).trim().toLowerCase() === value);
}
