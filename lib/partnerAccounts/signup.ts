import { recordAudit } from "./audit";
import { createDefaultAgreement } from "./defaultAgreement";
import { AccountError, invalid } from "./errors";
import { normalizeEmail } from "./identity";
import { createPartnerWithUniqueKey, findKeyConflicts, suggestPartnerKey } from "./keys";
import { checkPasswordStrength, hashPassword } from "./passwords";
import { assertEmailFree } from "./staff";
import type { AccountsDb, RequestMeta } from "./types";

/**
 * Self sign-up of a depositor from the link we send (`/partners/inscription?code=…`): the partner and its OWNER are
 * created at once, with a password, and the person is signed in. No application to review, no invitation e-mail.
 *
 * The link carries the sign-up code (`PARTNER_SIGNUP_CODE`); without a matching code the form is refused, so the
 * page is public but the door is not. The partner key is three letters taken from the name, made unique.
 */

export type SignupInput = {
  name?: unknown;
  contactName?: unknown;
  email?: unknown;
  password?: unknown;
  code?: unknown;
  /** Honeypot: a person never fills it. */
  website?: unknown;
};

export type SignupSuccess = { ok: true; partnerId: string; partnerKey: string; userId: string; userRole: "OWNER"; sessionVersion: number };

export function signupOpen(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PARTNER_SIGNUP_CODE?.trim());
}

function codeMatches(provided: unknown, env: NodeJS.ProcessEnv): boolean {
  const expected = env.PARTNER_SIGNUP_CODE?.trim();
  if (!expected) return false;
  return typeof provided === "string" && provided.trim() === expected;
}

/** Three letters from the name (A–Z only), then the same two plus a letter, then two plus a digit: the first free one. */
export function threeLetterCandidates(name: string, contactName: string): string[] {
  const letters = (s: string) => suggestPartnerKey(s).replace(/[^A-Z]/g, "");
  let base = letters(name);
  if (base.length < 3) base = (base + letters(contactName) + "RLX").slice(0, 3);
  base = base.slice(0, 3);
  const out = [base];
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") out.push(base.slice(0, 2) + c);
  for (const d of "0123456789") out.push(base.slice(0, 2) + d);
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") out.push(base[0] + c + base[2]);
  return [...new Set(out)];
}

export async function signUpPartner(db: AccountsDb, input: SignupInput, meta: RequestMeta, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<SignupSuccess> {
  if (typeof input.website === "string" && input.website.trim() !== "") throw invalid("Inscription refusée.", "REFUSED");
  if (!signupOpen(env) || !codeMatches(input.code, env)) {
    throw new AccountError("SIGNUP_CLOSED", "Inscription sur invitation : utilisez le lien que nous vous avons envoyé, ou faites une demande d'accès.", 403);
  }
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 120) : "";
  if (name.length < 2) throw invalid("Nom (entreprise ou personne) requis.", "NAME_INVALID");
  const contactName = typeof input.contactName === "string" ? input.contactName.trim().slice(0, 120) : "";
  if (contactName.length < 2) throw invalid("Votre nom est requis.", "CONTACT_REQUIRED");
  const email = normalizeEmail(input.email);
  if (!email) throw invalid("Adresse e-mail invalide.", "EMAIL_INVALID");
  const weak = checkPasswordStrength(input.password, { email });
  if (weak) throw invalid(weak.message, weak.code);
  await assertEmailFree(db, email);
  const passwordHash = await hashPassword(String(input.password));

  let key: string | null = null;
  for (const candidate of threeLetterCandidates(name, contactName)) {
    if ((await findKeyConflicts(db, candidate)).length === 0) {
      key = candidate;
      break;
    }
  }
  if (!key) throw new AccountError("KEY_EXHAUSTED", "Impossible d'attribuer un code à ce nom : contactez-nous.", 409);

  const created = await createPartnerWithUniqueKey(db, { key }, async (tx, k) => {
    const partner = await tx.partner.create({
      data: { key: k, name, active: true, contactEmail: email, contactName },
      select: { id: true, key: true },
    });
    const user = await tx.partnerUser.create({
      data: {
        partnerId: String(partner.id),
        email,
        passwordHash,
        name: contactName,
        accountRole: "OWNER",
        status: "ACTIVE",
        passwordChangedAt: now,
        sessionVersion: 0,
      },
      select: { id: true, sessionVersion: true },
    });
    // Version 1 of the deposit agreement with the defaults: his pairs can be received and sold from day one.
    await createDefaultAgreement(tx, String(partner.id), now);
    return { partner, user };
  });
  await recordAudit(db, { kind: "SIGNUP", success: true, email, partnerUserId: String(created.user.id), partnerId: String(created.partner.id), meta }, now);
  console.info("[PARTNER_SIGNUP] new depositor", { key: created.partner.key, name });
  return {
    ok: true,
    partnerId: String(created.partner.id),
    partnerKey: String(created.partner.key),
    userId: String(created.user.id),
    userRole: "OWNER",
    sessionVersion: Number(created.user.sessionVersion ?? 0),
  };
}
