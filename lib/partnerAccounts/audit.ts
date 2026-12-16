import { hashEmail, hashIp } from "./identity";
import {
  LOGIN_MAX_FAILURES_PER_EMAIL,
  LOGIN_MAX_FAILURES_PER_IP,
  LOGIN_WINDOW_MS,
  RESET_MAX_PER_EMAIL,
  RESET_MAX_PER_IP,
  SET_PASSWORD_MAX_FAILURES_PER_IP,
  type AccountsDb,
  type RequestMeta,
} from "./types";

/**
 * PartnerLoginAudit: the trail of every password login, reset request and refused attempt, and the counter
 * behind the rate limits (so the limit holds across instances and restarts).
 */

export type AuditKind = "LOGIN" | "LOGIN_BLOCKED" | "RESET_REQUEST" | "SET_PASSWORD" | "SIGNUP";

export type AuditInput = {
  kind: AuditKind;
  success: boolean;
  reason?: string | null;
  partnerUserId?: string | null;
  partnerId?: string | null;
  email?: string | null;
  meta: RequestMeta;
};

/** Never throws: a failing audit write must not turn a refused login into a 500 (nor an accepted one). */
export async function recordAudit(db: AccountsDb, input: AuditInput, now: Date = new Date()): Promise<void> {
  try {
    await db.partnerLoginAudit.create({
      data: {
        kind: input.kind,
        success: input.success,
        reason: input.reason ?? null,
        partnerUserId: input.partnerUserId ?? null,
        partnerId: input.partnerId ?? null,
        ipHash: hashIp(input.meta.ip),
        emailHash: input.email ? hashEmail(input.email) : null,
        userAgent: input.meta.userAgent,
        createdAt: now,
      },
    });
  } catch (err) {
    console.warn("[partner-accounts] audit write failed:", (err as Error)?.message ?? err);
  }
}

export type RateLimitVerdict = { limited: boolean; retryAfterSeconds: number };

type Scope = { field: "ipHash" | "emailHash"; value: string; max: number };

/** Oldest-first timestamps are not needed: the Nth most recent row says when the window frees a slot. */
async function scopeVerdict(
  db: AccountsDb,
  base: Record<string, unknown>,
  scope: Scope,
  now: Date,
  windowMs: number
): Promise<RateLimitVerdict> {
  const rows = await db.partnerLoginAudit.findMany({
    where: { ...base, [scope.field]: scope.value, createdAt: { gte: new Date(now.getTime() - windowMs) } },
    orderBy: { createdAt: "desc" },
    take: scope.max,
    select: { createdAt: true },
  });
  if (rows.length < scope.max) return { limited: false, retryAfterSeconds: 0 };
  const oldestCounted = new Date(rows[rows.length - 1].createdAt).getTime();
  return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil((oldestCounted + windowMs - now.getTime()) / 1000)) };
}

function worst(a: RateLimitVerdict, b: RateLimitVerdict): RateLimitVerdict {
  if (!a.limited) return b;
  if (!b.limited) return a;
  return a.retryAfterSeconds >= b.retryAfterSeconds ? a : b;
}

/** 5 failures per email / 10 per IP in 15 minutes. */
export async function checkLoginRateLimit(
  db: AccountsDb,
  input: { email: string | null; meta: RequestMeta },
  now: Date = new Date()
): Promise<RateLimitVerdict> {
  const base = { kind: "LOGIN", success: false };
  const byIp = await scopeVerdict(db, base, { field: "ipHash", value: hashIp(input.meta.ip), max: LOGIN_MAX_FAILURES_PER_IP }, now, LOGIN_WINDOW_MS);
  const byEmail = input.email
    ? await scopeVerdict(db, base, { field: "emailHash", value: hashEmail(input.email), max: LOGIN_MAX_FAILURES_PER_EMAIL }, now, LOGIN_WINDOW_MS)
    : { limited: false, retryAfterSeconds: 0 };
  return worst(byIp, byEmail);
}

/** Reset requests count whether or not the address exists (the answer is the same either way). */
export async function checkResetRateLimit(
  db: AccountsDb,
  input: { email: string | null; meta: RequestMeta },
  now: Date = new Date()
): Promise<RateLimitVerdict> {
  const base = { kind: "RESET_REQUEST" };
  const byIp = await scopeVerdict(db, base, { field: "ipHash", value: hashIp(input.meta.ip), max: RESET_MAX_PER_IP }, now, LOGIN_WINDOW_MS);
  const byEmail = input.email
    ? await scopeVerdict(db, base, { field: "emailHash", value: hashEmail(input.email), max: RESET_MAX_PER_EMAIL }, now, LOGIN_WINDOW_MS)
    : { limited: false, retryAfterSeconds: 0 };
  return worst(byIp, byEmail);
}

/** Wrong or expired links tried from one address. */
export async function checkSetPasswordRateLimit(
  db: AccountsDb,
  input: { meta: RequestMeta },
  now: Date = new Date()
): Promise<RateLimitVerdict> {
  return scopeVerdict(
    db,
    { kind: "SET_PASSWORD", success: false },
    { field: "ipHash", value: hashIp(input.meta.ip), max: SET_PASSWORD_MAX_FAILURES_PER_IP },
    now,
    LOGIN_WINDOW_MS
  );
}
