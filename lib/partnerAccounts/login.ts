import { checkLoginRateLimit, recordAudit } from "./audit";
import { normalizeEmail } from "./identity";
import { burnVerification, hashPassword, verifyPasswordHash } from "./passwords";
import { LOCKOUT_MS, LOCKOUT_THRESHOLD, type AccountRole, type AccountsDb, type RequestMeta } from "./types";

/**
 * Email + password login. Every refusal is the same message and the same status (401) whatever the reason —
 * unknown email, wrong password, invited or disabled user, locked account — so the answer reveals nothing. The one
 * exception is the rate limit (429), which counts attempts per email and per IP whether or not the account exists.
 */

export const GENERIC_LOGIN_ERROR = "Adresse e-mail ou mot de passe incorrect.";
export const RATE_LIMITED_ERROR = "Trop de tentatives. Réessayez dans quelques minutes.";

export type LoginSuccess = {
  ok: true;
  partnerId: string;
  partnerKey: string;
  userId: string;
  userRole: AccountRole;
  sessionVersion: number;
};

export type LoginFailure = { ok: false; status: 400 | 401 | 429; error: string; retryAfterSeconds?: number };

export async function loginWithPassword(
  db: AccountsDb,
  input: { email: unknown; password: unknown; meta: RequestMeta },
  now: Date = new Date()
): Promise<LoginSuccess | LoginFailure> {
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" ? input.password : "";
  if (!email || !password || password.length > 1000) {
    return { ok: false, status: 400, error: "Adresse e-mail et mot de passe requis." };
  }

  const verdict = await checkLoginRateLimit(db, { email, meta: input.meta }, now);
  if (verdict.limited) {
    await recordAudit(db, { kind: "LOGIN_BLOCKED", success: false, reason: "RATE_LIMITED", email, meta: input.meta }, now);
    return { ok: false, status: 429, error: RATE_LIMITED_ERROR, retryAfterSeconds: verdict.retryAfterSeconds };
  }

  const refuse = async (reason: string, user?: Record<string, any> | null): Promise<LoginFailure> => {
    await recordAudit(
      db,
      { kind: "LOGIN", success: false, reason, email, partnerUserId: user?.id ?? null, partnerId: user?.partnerId ?? null, meta: input.meta },
      now
    );
    return { ok: false, status: 401, error: GENERIC_LOGIN_ERROR };
  };

  const user = await db.partnerUser.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: {
      id: true,
      partnerId: true,
      email: true,
      passwordHash: true,
      status: true,
      accountRole: true,
      failedLoginCount: true,
      lockedUntil: true,
      sessionVersion: true,
      partner: { select: { id: true, key: true, active: true } },
    },
  });

  if (!user) {
    await burnVerification(password);
    return refuse("UNKNOWN_EMAIL");
  }
  if (user.status !== "ACTIVE" || !user.partner?.active) {
    await burnVerification(password);
    return refuse("INACTIVE", user);
  }
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > now.getTime()) {
    await burnVerification(password);
    return refuse("LOCKED", user);
  }

  const check = await verifyPasswordHash(password, user.passwordHash);
  if (!check.ok) {
    const updated = await db.partnerUser.update({
      where: { id: user.id },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    if (Number(updated.failedLoginCount) >= LOCKOUT_THRESHOLD) {
      await db.partnerUser.update({
        where: { id: user.id },
        data: { lockedUntil: new Date(now.getTime() + LOCKOUT_MS), failedLoginCount: 0 },
      });
      return refuse("LOCKOUT_STARTED", user);
    }
    return refuse("BAD_PASSWORD", user);
  }

  const data: Record<string, unknown> = { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now };
  // A row from before accounts (pbkdf2, plain) moves to scrypt the first time its owner proves the password.
  if (check.needsRehash) data.passwordHash = await hashPassword(password);
  await db.partnerUser.update({ where: { id: user.id }, data });
  await recordAudit(
    db,
    { kind: "LOGIN", success: true, reason: "OK", email, partnerUserId: user.id, partnerId: user.partnerId, meta: input.meta },
    now
  );
  return {
    ok: true,
    partnerId: String(user.partnerId),
    partnerKey: String(user.partner.key),
    userId: String(user.id),
    userRole: user.accountRole === "MEMBER" ? "MEMBER" : "OWNER",
    sessionVersion: Number(user.sessionVersion ?? 0),
  };
}
