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
 * user's current one (a password change signs every other session out), the partner must be active, and the
 * deposit agreement must have been accepted. While it has not, the session is refused (null) except where the
 * caller opts in with `allowTermsPending` (the screen that shows the agreement, the identity call).
 * A failing check is a refusal, never a pass.
 */
export async function getPartnerSession(
  req: NextRequest,
  options: { allowTermsPending?: boolean } = {}
): Promise<PartnerSession | null> {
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
    if (verdict.termsPending && !options.allowTermsPending) return null;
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
