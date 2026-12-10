import { checkResetRateLimit, checkSetPasswordRateLimit, recordAudit } from "./audit";
import { renderInvitationMail, renderResetMail } from "./emailTemplates";
import { AccountError, conflict, invalid, notFound } from "./errors";
import { normalizeEmail } from "./identity";
import { sendAccountMail, type MailDelivery, type MailerLike } from "./mail";
import { resolvePortalBaseUrl, setPasswordLink } from "./baseUrl";
import { UNUSABLE_PASSWORD_HASH, checkPasswordStrength, hashPassword } from "./passwords";
import { invalidateSessionCache } from "./sessionCheck";
import { consumeToken, issueToken, peekToken, revokeTokens } from "./tokens";
import {
  INVITE_TTL_MS,
  MAX_USERS_PER_PARTNER,
  RESET_TTL_MS,
  type AccountRole,
  type AccountsDb,
  type RequestMeta,
} from "./types";

/**
 * Invitations (72 h), the set-password step shared by invitations and resets, and password reset (1 h).
 * Tokens are stored hashed and work once (see tokens.ts).
 */

export type Deps = {
  now?: Date;
  mailer?: MailerLike;
  /** Address used for links when the environment names none (staff-initiated mails only). */
  fallbackOrigin?: string | null;
};

export type Inviter = { kind: "staff"; label: string } | { kind: "owner"; userId: string; name: string | null };

export type InvitationResult = {
  user: { id: string; email: string; name: string | null; accountRole: AccountRole; status: string };
  expiresAt: string;
  delivery: MailDelivery;
  /** Present only when the email could not be sent: the staff member (or the OWNER) passes it on. */
  link: string | null;
};

const createdByOf = (inviter: Inviter): string => (inviter.kind === "staff" ? `staff:${inviter.label}`.slice(0, 120) : `owner:${inviter.userId}`);

export type PreparedInvitation = {
  user: InvitationResult["user"];
  partnerName: string;
  email: string;
  role: AccountRole;
  inviter: Inviter;
  token: { raw: string; expiresAt: Date };
};

/**
 * Database half of an invitation (checks, user row, token). Takes a client or an open transaction, so a partner and
 * its first OWNER can be created together. A first invitation creates the user (status INVITED, no usable
 * password); inviting an address still INVITED in the same partner replaces the previous link.
 */
export async function prepareInvitation(
  db: AccountsDb,
  input: { partnerId: string; email: unknown; name?: unknown; role: AccountRole; inviter: Inviter },
  now: Date = new Date()
): Promise<PreparedInvitation> {
  const email = normalizeEmail(input.email);
  if (!email) throw invalid("Adresse e-mail invalide.", "EMAIL_INVALID");
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : null;

  const partner = await db.partner.findUnique({ where: { id: input.partnerId }, select: { id: true, name: true, active: true } });
  if (!partner || !partner.active) throw notFound("Partenaire introuvable ou inactif.");

  const existing = await db.partnerUser.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, partnerId: true, status: true, accountRole: true, name: true, email: true },
  });
  if (existing && existing.partnerId !== partner.id) {
    throw conflict("Cette adresse e-mail est déjà utilisée par un autre compte.", "EMAIL_TAKEN");
  }
  if (existing && existing.status !== "INVITED") {
    throw conflict("Cette personne a déjà un compte.", "ALREADY_MEMBER");
  }
  if (!existing) {
    const count = await db.partnerUser.count({ where: { partnerId: partner.id } });
    if (count >= MAX_USERS_PER_PARTNER) throw conflict(`Limite de ${MAX_USERS_PER_PARTNER} utilisateurs atteinte.`, "USER_LIMIT");
  }

  const user =
    existing ??
    (await db.partnerUser.create({
      data: {
        partnerId: partner.id,
        email,
        name,
        passwordHash: UNUSABLE_PASSWORD_HASH,
        role: "partner",
        accountRole: input.role,
        status: "INVITED",
        createdAt: now,
      },
      select: { id: true, email: true, name: true, accountRole: true, status: true },
    }));
  if (existing && (name || input.role !== existing.accountRole)) {
    await db.partnerUser.update({ where: { id: existing.id }, data: { ...(name ? { name } : {}), accountRole: input.role } });
  }
  const token = await issueToken(db, { kind: "INVITE", partnerUserId: String(user.id), ttlMs: INVITE_TTL_MS, createdBy: createdByOf(input.inviter), now });
  return {
    user: { id: String(user.id), email: String(user.email ?? email), name: name ?? user.name ?? null, accountRole: input.role, status: "INVITED" },
    partnerName: String(partner.name),
    email,
    role: input.role,
    inviter: input.inviter,
    token,
  };
}

/** Mail half: builds the link, sends it, and hands the link back only when the mail could not go. */
export async function dispatchInvitation(prepared: PreparedInvitation, deps: Deps = {}): Promise<InvitationResult> {
  const base = resolvePortalBaseUrl(deps.fallbackOrigin);
  const link = base ? setPasswordLink(base, prepared.token.raw) : null;
  let delivery: MailDelivery = { sent: false, reason: "NO_PUBLIC_URL" };
  if (link) {
    const mail = renderInvitationMail({
      to: prepared.email,
      name: prepared.user.name,
      partnerName: prepared.partnerName,
      inviterName: prepared.inviter.kind === "owner" ? prepared.inviter.name : null,
      role: prepared.role,
      link,
    });
    delivery = await sendAccountMail(prepared.email, mail, deps.mailer);
  } else {
    console.warn("[partner-accounts] no public base URL configured: invitation link cannot be built.");
  }
  return { user: prepared.user, expiresAt: prepared.token.expiresAt.toISOString(), delivery, link: delivery.sent ? null : link };
}

export async function inviteUser(
  db: AccountsDb,
  input: { partnerId: string; email: unknown; name?: unknown; role: AccountRole; inviter: Inviter },
  deps: Deps = {}
): Promise<InvitationResult> {
  const now = deps.now ?? new Date();
  const prepared = await db.$transaction((tx) => prepareInvitation(tx, input, now));
  return dispatchInvitation(prepared, deps);
}

export type TokenPreview = { kind: "INVITE" | "RESET"; email: string; partnerName: string };

/** For the set-password page: who the link is for. Reveals nothing unless the token is valid. */
export async function previewToken(db: AccountsDb, raw: unknown, meta: RequestMeta, now: Date = new Date()): Promise<TokenPreview> {
  const limit = await checkSetPasswordRateLimit(db, { meta }, now);
  if (limit.limited) throw new AccountError("RATE_LIMITED", "Trop de tentatives. Réessayez dans quelques minutes.", 429, { retryAfterSeconds: limit.retryAfterSeconds });
  const info = await peekToken(db, raw, now);
  const user = info
    ? await db.partnerUser.findUnique({ where: { id: info.partnerUserId }, select: { email: true, status: true, partner: { select: { name: true, active: true } } } })
    : null;
  if (!info || !user || user.status === "DISABLED" || !user.partner?.active) {
    await recordAudit(db, { kind: "SET_PASSWORD", success: false, reason: "BAD_TOKEN", meta }, now);
    throw new AccountError("TOKEN_INVALID", "Ce lien n'est plus valable. Demandez un nouveau lien.", 400);
  }
  return { kind: info.kind, email: String(user.email), partnerName: String(user.partner.name) };
}

/**
 * Sets the password with a valid link (invitation or reset). The user becomes ACTIVE, every earlier session and
 * unused link stops working (sessionVersion + 1), the failure counters are cleared. The link is consumed in the
 * same transaction as the password change: a failure leaves it usable.
 */
export async function setPasswordWithToken(
  db: AccountsDb,
  input: { token: unknown; password: unknown; meta: RequestMeta },
  now: Date = new Date()
): Promise<{ userId: string; email: string }> {
  const limit = await checkSetPasswordRateLimit(db, { meta: input.meta }, now);
  if (limit.limited) throw new AccountError("RATE_LIMITED", "Trop de tentatives. Réessayez dans quelques minutes.", 429, { retryAfterSeconds: limit.retryAfterSeconds });

  const bad = async (reason: string) => {
    await recordAudit(db, { kind: "SET_PASSWORD", success: false, reason, meta: input.meta }, now);
    return new AccountError("TOKEN_INVALID", "Ce lien n'est plus valable. Demandez un nouveau lien.", 400);
  };

  const info = await peekToken(db, input.token, now);
  if (!info) throw await bad("BAD_TOKEN");
  const user = await db.partnerUser.findUnique({
    where: { id: info.partnerUserId },
    select: { id: true, email: true, partnerId: true, status: true, partner: { select: { active: true } } },
  });
  if (!user || user.status === "DISABLED" || !user.partner?.active) throw await bad("BAD_TOKEN");

  const problem = checkPasswordStrength(input.password, { email: String(user.email) });
  if (problem) throw invalid(problem.message, problem.code);
  const passwordHash = await hashPassword(String(input.password));

  await db.$transaction(async (tx) => {
    const used = await consumeToken(tx, input.token, now);
    if (!used || used.partnerUserId !== String(user.id)) throw await bad("TOKEN_RACE");
    await tx.partnerUser.update({
      where: { id: user.id },
      data: {
        passwordHash,
        status: "ACTIVE",
        passwordChangedAt: now,
        failedLoginCount: 0,
        lockedUntil: null,
        sessionVersion: { increment: 1 },
      },
    });
    await revokeTokens(tx, String(user.id), now);
  });
  invalidateSessionCache(String(user.id));
  await recordAudit(
    db,
    { kind: "SET_PASSWORD", success: true, reason: "OK", email: String(user.email), partnerUserId: String(user.id), partnerId: String(user.partnerId), meta: input.meta },
    now
  );
  return { userId: String(user.id), email: String(user.email) };
}

/**
 * Asks for a reset link. The answer is the same whether or not the address has an account (the only different
 * answer is the rate limit, which counts every request). The mail goes out in the background so response times do
 * not tell the two cases apart either.
 */
export async function requestPasswordReset(
  db: AccountsDb,
  input: { email: unknown; meta: RequestMeta },
  deps: Deps = {}
): Promise<{ accepted: true }> {
  const now = deps.now ?? new Date();
  const email = normalizeEmail(input.email);
  const limit = await checkResetRateLimit(db, { email, meta: input.meta }, now);
  if (limit.limited) {
    throw new AccountError("RATE_LIMITED", "Trop de demandes. Réessayez dans quelques minutes.", 429, { retryAfterSeconds: limit.retryAfterSeconds });
  }
  await recordAudit(db, { kind: "RESET_REQUEST", success: true, reason: "REQUESTED", email, meta: input.meta }, now);
  if (!email) return { accepted: true };

  const user = await db.partnerUser.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, email: true, name: true, status: true, partner: { select: { active: true } } },
  });
  if (!user || user.status === "DISABLED" || !user.partner?.active) return { accepted: true };

  const base = resolvePortalBaseUrl(deps.fallbackOrigin);
  if (!base) {
    console.warn("[partner-accounts] no public base URL configured: reset link not sent.");
    return { accepted: true };
  }
  const token = await issueToken(db, { kind: "RESET", partnerUserId: String(user.id), ttlMs: RESET_TTL_MS, createdBy: "self", now });
  const mail = renderResetMail({ to: email, name: user.name ?? null, link: setPasswordLink(base, token.raw) });
  void sendAccountMail(String(user.email), mail, deps.mailer);
  return { accepted: true };
}
