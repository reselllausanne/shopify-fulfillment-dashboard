import { checkLoginRateLimit, recordAudit } from "./audit";
import { AccountError, conflict, forbidden, invalid, notFound } from "./errors";
import { hashPassword, checkPasswordStrength, verifyPasswordHash } from "./passwords";
import { invalidateSessionCache } from "./sessionCheck";
import { revokeTokens } from "./tokens";
import type { AccountRole, AccountsDb, RequestMeta, SessionUser } from "./types";

/**
 * What a signed-in user does to accounts. Every function takes the SessionUser (partner and role come from the
 * verified session) and every lookup of another user is scoped by `partnerId`: a user of partner A never reaches
 * a row of partner B, a foreign id answers the same "not found" as an unknown one.
 */

export type UserRow = {
  id: string;
  email: string;
  name: string | null;
  accountRole: AccountRole;
  status: string;
  lastLoginAt: string | null;
  /** When the pending invitation stops working (INVITED users only). */
  inviteExpiresAt: string | null;
};

const iso = (v: unknown): string | null => (v ? new Date(v as string | Date).toISOString() : null);

export function requireOwner(actor: SessionUser): void {
  if (actor.userRole !== "OWNER") throw forbidden();
}

export async function listPartnerUsers(db: AccountsDb, actor: SessionUser): Promise<UserRow[]> {
  requireOwner(actor);
  return listUsersOfPartner(db, actor.partnerId);
}

/** Shared with the staff screen (which has no session user, only a partner id it chose). */
export async function listUsersOfPartner(db: AccountsDb, partnerId: string, now: Date = new Date()): Promise<UserRow[]> {
  const users = await db.partnerUser.findMany({
    where: { partnerId },
    orderBy: [{ createdAt: "asc" }],
    select: { id: true, email: true, name: true, accountRole: true, status: true, lastLoginAt: true },
  });
  const invited = users.filter((u) => u.status === "INVITED").map((u) => String(u.id));
  const tokens = invited.length
    ? await db.partnerAuthToken.findMany({
        where: { partnerUserId: { in: invited }, kind: "INVITE", usedAt: null, expiresAt: { gt: now } },
        select: { partnerUserId: true, expiresAt: true },
      })
    : [];
  const expiry = new Map(tokens.map((t) => [String(t.partnerUserId), iso(t.expiresAt)]));
  return users.map((u) => ({
    id: String(u.id),
    email: String(u.email),
    name: u.name ?? null,
    accountRole: u.accountRole === "MEMBER" ? "MEMBER" : "OWNER",
    status: String(u.status),
    lastLoginAt: iso(u.lastLoginAt),
    inviteExpiresAt: expiry.get(String(u.id)) ?? null,
  }));
}

/** OWNER removes a MEMBER of his own partner. Not himself, not another OWNER. */
export async function removeMember(db: AccountsDb, actor: SessionUser, targetUserId: string): Promise<void> {
  requireOwner(actor);
  if (targetUserId === actor.userId) throw conflict("Vous ne pouvez pas vous retirer vous-même.", "CANNOT_REMOVE_SELF");
  const target = await db.partnerUser.findFirst({
    where: { id: targetUserId, partnerId: actor.partnerId },
    select: { id: true, accountRole: true },
  });
  if (!target) throw notFound("Utilisateur introuvable.");
  if (target.accountRole !== "MEMBER") throw forbidden("Un propriétaire ne peut pas être retiré ici.", "CANNOT_REMOVE_OWNER");
  await deleteUser(db, actor.partnerId, String(target.id));
}

/** Deletes the user and everything that could still open a door for them. */
export async function deleteUser(db: AccountsDb, partnerId: string, userId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    await revokeTokens(tx, userId);
    const removed = await tx.partnerUser.deleteMany({ where: { id: userId, partnerId } });
    if (removed.count !== 1) throw notFound("Utilisateur introuvable.");
  });
  invalidateSessionCache(userId);
}

export type Profile = {
  id: string;
  email: string;
  name: string | null;
  accountRole: AccountRole;
  notifyOnSale: boolean;
  notifyOnPayout: boolean;
  lastLoginAt: string | null;
};

const PROFILE_SELECT = { id: true, email: true, name: true, accountRole: true, notifyOnSale: true, notifyOnPayout: true, lastLoginAt: true } as const;

function toProfile(u: Record<string, any>): Profile {
  return {
    id: String(u.id),
    email: String(u.email),
    name: u.name ?? null,
    accountRole: u.accountRole === "MEMBER" ? "MEMBER" : "OWNER",
    notifyOnSale: Boolean(u.notifyOnSale),
    notifyOnPayout: Boolean(u.notifyOnPayout),
    lastLoginAt: iso(u.lastLoginAt),
  };
}

export async function getProfile(db: AccountsDb, actor: SessionUser): Promise<Profile> {
  const user = await db.partnerUser.findFirst({ where: { id: actor.userId, partnerId: actor.partnerId }, select: PROFILE_SELECT });
  if (!user) throw notFound("Compte introuvable.");
  return toProfile(user);
}

export async function updateProfile(
  db: AccountsDb,
  actor: SessionUser,
  input: { name?: unknown; notifyOnSale?: unknown; notifyOnPayout?: unknown }
): Promise<Profile> {
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) {
    if (input.name !== null && typeof input.name !== "string") throw invalid("Nom invalide.");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length > 120) throw invalid("Nom trop long (120 caractères maximum).");
    data.name = name || null;
  }
  for (const key of ["notifyOnSale", "notifyOnPayout"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") throw invalid("Préférence invalide.");
    data[key] = input[key];
  }
  if (Object.keys(data).length === 0) return getProfile(db, actor);
  const found = await db.partnerUser.updateMany({ where: { id: actor.userId, partnerId: actor.partnerId }, data });
  if (found.count !== 1) throw notFound("Compte introuvable.");
  return getProfile(db, actor);
}

/**
 * The signed-in user changes his password. The current one is required (and a wrong one counts like a failed
 * login: same limits, same trail). sessionVersion + 1 signs every other session out; the caller re-issues the
 * cookie of this one with the returned version.
 */
export async function changePassword(
  db: AccountsDb,
  actor: SessionUser,
  input: { current: unknown; next: unknown; meta: RequestMeta },
  now: Date = new Date()
): Promise<{ sessionVersion: number }> {
  const user = await db.partnerUser.findFirst({
    where: { id: actor.userId, partnerId: actor.partnerId },
    select: { id: true, email: true, passwordHash: true, sessionVersion: true },
  });
  if (!user) throw notFound("Compte introuvable.");
  const email = String(user.email);

  const limit = await checkLoginRateLimit(db, { email, meta: input.meta }, now);
  if (limit.limited) {
    throw new AccountError("RATE_LIMITED", "Trop de tentatives. Réessayez dans quelques minutes.", 429, { retryAfterSeconds: limit.retryAfterSeconds });
  }
  const current = typeof input.current === "string" ? input.current : "";
  const check = await verifyPasswordHash(current, user.passwordHash);
  if (!check.ok) {
    await recordAudit(db, { kind: "LOGIN", success: false, reason: "BAD_CURRENT_PASSWORD", email, partnerUserId: String(user.id), partnerId: actor.partnerId, meta: input.meta }, now);
    throw new AccountError("CURRENT_PASSWORD_WRONG", "Le mot de passe actuel est incorrect.", 400);
  }
  const problem = checkPasswordStrength(input.next, { email });
  if (problem) throw invalid(problem.message, problem.code);
  if (input.next === current) throw invalid("Le nouveau mot de passe doit être différent de l'actuel.", "PASSWORD_UNCHANGED");

  const passwordHash = await hashPassword(String(input.next));
  const updated = await db.partnerUser.update({
    where: { id: user.id },
    data: { passwordHash, passwordChangedAt: now, failedLoginCount: 0, lockedUntil: null, sessionVersion: { increment: 1 } },
    select: { sessionVersion: true },
  });
  await revokeTokens(db, String(user.id), now);
  invalidateSessionCache(String(user.id));
  return { sessionVersion: Number(updated.sessionVersion) };
}
