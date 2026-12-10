import { IBAN_HOLD_HOURS } from "./config";
import { checkIban, isValidBic, normalizeBic, normalizeIban } from "./iban";
import type { ProfileState, SkipReason } from "./payoutPlan";

/**
 * Bank details of a depositor. PURE rules (the database adapter is profileDb.ts):
 *   first IBAN       stored as given, not validated: nobody is paid until a person validates it
 *   changed IBAN     (or holder) goes to `pending*` and waits 48 h (holdUntil); nothing is paid in the meantime
 *   validation       a person promotes the pending details once the hold is over
 */

export type ProfileRow = {
  iban: string;
  accountHolder: string;
  bic: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
  vatNumber: string | null;
  verifiedAt: Date | null;
  pendingIban: string | null;
  pendingHolder: string | null;
  pendingBic: string | null;
  pendingSince: Date | null;
  holdUntil: Date | null;
};

export type ProfileInput = {
  accountHolder: string;
  /** Empty = keep the current IBAN. */
  iban?: string | null;
  bic?: string | null;
  addressLine1: string;
  addressLine2?: string | null;
  postalCode: string;
  city: string;
  country: string;
  vatNumber?: string | null;
};

export type ProfileChange =
  | { ok: false; errors: Record<string, string> }
  | {
      ok: true;
      /** What happened to the IBAN or the holder. */
      kind: "CREATED" | "CHANGE_HELD" | "DETAILS_ONLY";
      /** Columns to write. */
      set: Partial<ProfileRow>;
      /** A person has to be told (staff notice + mail to the partner). */
      alert: boolean;
    };

const text = (v: string | null | undefined, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function validateProfileInput(input: ProfileInput, hasCurrent: boolean): { errors: Record<string, string>; clean: ProfileInput & { iban: string | null } } {
  const errors: Record<string, string> = {};
  const clean = {
    accountHolder: text(input.accountHolder, 70),
    iban: normalizeIban(input.iban) || null,
    bic: normalizeBic(input.bic) || null,
    addressLine1: text(input.addressLine1, 70),
    addressLine2: text(input.addressLine2, 70) || null,
    postalCode: text(input.postalCode, 16),
    city: text(input.city, 35),
    country: text(input.country, 8).toUpperCase(),
    vatNumber: text(input.vatNumber, 30) || null,
  };
  if (!clean.accountHolder) errors.accountHolder = "Titulaire du compte requis.";
  if (!clean.addressLine1) errors.addressLine1 = "Adresse requise.";
  if (!clean.postalCode) errors.postalCode = "Code postal requis.";
  if (!clean.city) errors.city = "Localité requise.";
  if (!/^[A-Z]{2}$/.test(clean.country)) errors.country = "Pays : code à deux lettres (CH, FR...).";
  if (!clean.iban) {
    if (!hasCurrent) errors.iban = "IBAN requis.";
  } else {
    const check = checkIban(clean.iban);
    if (!check.ok) errors.iban = check.error;
  }
  if (clean.bic && !isValidBic(clean.bic)) errors.bic = "BIC invalide (8 ou 11 caractères).";
  return { errors, clean };
}

/** What saving the form does to the stored profile. */
export function planProfileChange(current: ProfileRow | null, input: ProfileInput, now: Date): ProfileChange {
  const { errors, clean } = validateProfileInput(input, Boolean(current));
  if (Object.keys(errors).length) return { ok: false, errors };

  const common = {
    addressLine1: clean.addressLine1,
    addressLine2: clean.addressLine2,
    postalCode: clean.postalCode,
    city: clean.city,
    country: clean.country,
    vatNumber: clean.vatNumber,
  };

  // Nothing was ever validated: the details are simply replaced, a person still has to validate them.
  if (!current || !current.verifiedAt) {
    return {
      ok: true,
      kind: "CREATED",
      alert: true,
      set: {
        ...common,
        accountHolder: clean.accountHolder,
        iban: clean.iban ?? (current ? normalizeIban(current.iban) : ""),
        bic: clean.bic,
        pendingIban: null,
        pendingHolder: null,
        pendingBic: null,
        pendingSince: null,
        holdUntil: null,
      },
    };
  }

  const ibanChanged = clean.iban !== null && clean.iban !== normalizeIban(current.iban);
  const holderChanged = clean.accountHolder !== current.accountHolder;
  // Same IBAN, same holder: the other details (address, VAT number, BIC) are saved at once, nothing is held.
  if (!ibanChanged && !holderChanged) {
    return { ok: true, kind: "DETAILS_ONLY", alert: false, set: { ...common, bic: clean.bic } };
  }
  const holdUntil = new Date(now.getTime() + IBAN_HOLD_HOURS * 3_600_000);
  return {
    ok: true,
    kind: "CHANGE_HELD",
    alert: true,
    set: {
      ...common,
      pendingIban: clean.iban ?? normalizeIban(current.iban),
      pendingHolder: clean.accountHolder,
      pendingBic: clean.bic,
      pendingSince: now,
      holdUntil,
    },
  };
}

/** Why a depositor cannot be paid with these details at `asOf` (null = payable). */
export function profileIssue(profile: ProfileState | null, asOf: Date): SkipReason | null {
  if (!profile || !profile.iban) return "NO_PROFILE";
  if (profile.pendingIban) return "IBAN_PENDING";
  if (profile.holdUntil && profile.holdUntil.getTime() > asOf.getTime()) return "IBAN_HOLD";
  if (!profile.verifiedAt) return "UNVERIFIED";
  return checkIban(profile.iban).ok ? null : "IBAN_INVALID";
}

/** A person may promote the pending details only once the hold is over. */
export function canPromotePending(profile: Pick<ProfileRow, "pendingIban" | "holdUntil">, now: Date): { ok: true } | { ok: false; reason: string } {
  if (!profile.pendingIban) return { ok: false, reason: "Aucun changement en attente." };
  if (profile.holdUntil && profile.holdUntil.getTime() > now.getTime()) {
    return { ok: false, reason: `Attente de 48 h en cours, jusqu'au ${profile.holdUntil.toISOString()}.` };
  }
  return { ok: true };
}

export type ProfileStatus = "NONE" | "UNVERIFIED" | "VERIFIED" | "CHANGE_ON_HOLD" | "CHANGE_TO_VALIDATE";

/** Where a depositor's details stand, from the few fields that decide it. */
export function profileStatusOf(p: Pick<ProfileRow, "verifiedAt" | "pendingIban" | "holdUntil"> | null, now: Date): ProfileStatus {
  if (!p) return "NONE";
  if (p.pendingIban) return p.holdUntil && p.holdUntil.getTime() > now.getTime() ? "CHANGE_ON_HOLD" : "CHANGE_TO_VALIDATE";
  return p.verifiedAt ? "VERIFIED" : "UNVERIFIED";
}
