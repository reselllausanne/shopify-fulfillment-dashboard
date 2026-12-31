import type { AccountRole, AccountsDb } from "./types";
import { getAccountsDb } from "./types";
import { getTermsStatus, type TermsStatus } from "./terms";

/**
 * Server-side check of a session that carries a userId (accounts). Called by `getPartnerSession`.
 *
 *  - the user must still exist, be ACTIVE and belong to the partner named by the cookie;
 *  - the cookie's sessionVersion must equal the user's (a password change or a removal signs the user out);
 *  - the partner must be active;
 *  - the role is read from the database, never from the cookie;
 *  - `termsPending` tells whether the active deposit agreement was not accepted yet (information only, closes nothing).
 *
 * Results are cached for a few seconds per user so a busy page does not query on every call; a password change
 * clears the entry of this process at once, other processes follow within the TTL.
 */

export type SessionClaims = { partnerId: string; userId: string; sessionVersion: number | null };

export type SessionVerdict =
  | { ok: true; userRole: AccountRole; termsPending: boolean }
  | { ok: false; reason: "UNKNOWN_USER" | "INACTIVE" | "PARTNER_MISMATCH" | "REVOKED" | "PARTNER_INACTIVE" };

const TTL_MS = 15_000;
const cache = new Map<string, { at: number; value: SessionVerdict; claimsKey: string }>();

export function invalidateSessionCache(userId?: string): void {
  if (userId) cache.delete(userId);
  else cache.clear();
}

async function compute(db: AccountsDb, claims: SessionClaims, terms: (db: AccountsDb, partnerId: string) => Promise<TermsStatus>): Promise<SessionVerdict> {
  const user = await db.partnerUser.findUnique({
    where: { id: claims.userId },
    select: { id: true, partnerId: true, status: true, accountRole: true, sessionVersion: true, partner: { select: { active: true } } },
  });
  if (!user) return { ok: false, reason: "UNKNOWN_USER" };
  if (String(user.partnerId) !== claims.partnerId) return { ok: false, reason: "PARTNER_MISMATCH" };
  if (user.status !== "ACTIVE") return { ok: false, reason: "INACTIVE" };
  if (!user.partner?.active) return { ok: false, reason: "PARTNER_INACTIVE" };
  if (claims.sessionVersion === null || Number(user.sessionVersion ?? 0) !== claims.sessionVersion) return { ok: false, reason: "REVOKED" };
  const status = await terms(db, claims.partnerId);
  return { ok: true, userRole: user.accountRole === "MEMBER" ? "MEMBER" : "OWNER", termsPending: status.pending };
}

export async function verifyUserSession(
  claims: SessionClaims,
  deps: { db?: AccountsDb; now?: () => number; terms?: (db: AccountsDb, partnerId: string) => Promise<TermsStatus> } = {}
): Promise<SessionVerdict> {
  const now = (deps.now ?? Date.now)();
  const claimsKey = `${claims.partnerId}:${claims.sessionVersion}`;
  const hit = cache.get(claims.userId);
  if (hit && hit.claimsKey === claimsKey && now - hit.at < TTL_MS) return hit.value;
  const db = deps.db ?? (await getAccountsDb());
  const value = await compute(db, claims, deps.terms ?? getTermsStatus);
  cache.set(claims.userId, { at: now, value, claimsKey });
  return value;
}
