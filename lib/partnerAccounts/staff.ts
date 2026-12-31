import { createDefaultAgreement } from "./defaultAgreement";
import { AccountError, conflict, invalid, notFound } from "./errors";
import { createPartnerWithUniqueKey, findKeyConflicts, normalizePartnerKey, suggestPartnerKey } from "./keys";
import { dispatchInvitation, prepareInvitation, type Deps, type InvitationResult } from "./invitations";
import { deleteUser, listUsersOfPartner, type UserRow } from "./members";
import { normalizeEmail } from "./identity";
import { invalidateSessionCache } from "./sessionCheck";
import { revokeTokens } from "./tokens";
import type { AccountsDb } from "./types";

/** What the staff screens do: create a partner, invite its first OWNER, manage any partner's users. */

export type StaffPartnerRow = {
  id: string;
  key: string;
  name: string;
  active: boolean;
  contactEmail: string | null;
  users: UserRow[];
};

export async function listPartnersWithUsers(db: AccountsDb, now: Date = new Date()): Promise<StaffPartnerRow[]> {
  const partners = await db.partner.findMany({
    orderBy: [{ name: "asc" }],
    select: { id: true, key: true, name: true, active: true, contactEmail: true },
  });
  const rows: StaffPartnerRow[] = [];
  // One query per partner: dozens of partners, a screen opened by staff — simpler than a grouped join and index-backed.
  for (const p of partners) {
    rows.push({
      id: String(p.id),
      key: String(p.key),
      name: String(p.name),
      active: Boolean(p.active),
      contactEmail: p.contactEmail ?? null,
      users: await listUsersOfPartner(db, String(p.id), now),
    });
  }
  return rows;
}

export type CreatePartnerInput = {
  key: unknown;
  name: unknown;
  ownerEmail: unknown;
  ownerName?: unknown;
  contactName?: unknown;
  staffLabel: string;
};

export type CreatePartnerResult = {
  partner: { id: string; key: string; name: string };
  invitation: InvitationResult;
};

/**
 * Creates a partner under a canonical UPPERCASE key (refused when the key exists in ANY case) and invites its
 * first OWNER. The partner and the owner invitation are created together; the email goes out afterwards.
 */
export async function createPartnerWithOwner(db: AccountsDb, input: CreatePartnerInput, deps: Deps = {}): Promise<CreatePartnerResult> {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 2 || name.length > 120) throw invalid("Nom du partenaire requis (2 à 120 caractères).", "NAME_INVALID");
  const ownerEmail = normalizeEmail(input.ownerEmail);
  if (!ownerEmail) throw invalid("Adresse e-mail du propriétaire invalide.", "EMAIL_INVALID");
  await assertEmailFree(db, ownerEmail);

  const now = deps.now ?? new Date();
  const { partner, prepared } = await createPartnerWithUniqueKey(db, { key: input.key }, async (tx, key) => {
    const partner = await tx.partner.create({
      data: {
        key,
        name,
        active: true,
        contactEmail: ownerEmail,
        contactName: typeof input.contactName === "string" && input.contactName.trim() ? input.contactName.trim().slice(0, 120) : null,
      },
      select: { id: true, key: true, name: true },
    });
    const prepared = await prepareInvitation(
      tx,
      { partnerId: String(partner.id), email: ownerEmail, name: input.ownerName, role: "OWNER", inviter: { kind: "staff", label: input.staffLabel } },
      now
    );
    // Same as an accepted application or a self sign-up: without an ACTIVE agreement he can set no price and sell nothing.
    await createDefaultAgreement(tx, String(partner.id), now);
    return { partner, prepared };
  });
  const invitation = await dispatchInvitation(prepared, deps);
  return { partner: { id: String(partner.id), key: String(partner.key), name: String(partner.name) }, invitation };
}

export async function assertEmailFree(db: AccountsDb, email: string): Promise<void> {
  const existing = await db.partnerUser.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
  if (existing) throw conflict("Cette adresse e-mail est déjà utilisée par un autre compte.", "EMAIL_TAKEN");
}

/** The key check alone, for the form (before anything is created). */
export async function checkPartnerKey(db: AccountsDb, raw: unknown): Promise<{ key: string; available: boolean; existing: string[] }> {
  const key = normalizePartnerKey(raw);
  const found = await findKeyConflicts(db, key);
  return { key, available: found.length === 0, existing: found.map((f) => f.key) };
}

export { suggestPartnerKey };

export type StaffUserAction = "disable" | "enable" | "unlock" | "remove";

/** Staff acts on a user of a partner it chose. The user must belong to that partner. */
export async function applyStaffUserAction(
  db: AccountsDb,
  input: { partnerId: string; userId: string; action: StaffUserAction },
  now: Date = new Date()
): Promise<void> {
  const user = await db.partnerUser.findFirst({
    where: { id: input.userId, partnerId: input.partnerId },
    select: { id: true, status: true, accountRole: true },
  });
  if (!user) throw notFound("Utilisateur introuvable.");

  switch (input.action) {
    case "remove":
      await deleteUser(db, input.partnerId, String(user.id));
      return;
    case "disable":
      if (user.status === "INVITED") throw conflict("Cette personne n'a pas encore activé son compte : retirez-la plutôt.", "STILL_INVITED");
      await db.partnerUser.update({ where: { id: user.id }, data: { status: "DISABLED", sessionVersion: { increment: 1 } } });
      await revokeTokens(db, String(user.id), now);
      invalidateSessionCache(String(user.id));
      return;
    case "enable":
      if (user.status !== "DISABLED") throw conflict("Ce compte n'est pas désactivé.", "NOT_DISABLED");
      await db.partnerUser.update({ where: { id: user.id }, data: { status: "ACTIVE", failedLoginCount: 0, lockedUntil: null } });
      invalidateSessionCache(String(user.id));
      return;
    case "unlock":
      await db.partnerUser.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
      return;
    default:
      throw new AccountError("UNKNOWN_ACTION", "Action inconnue.", 400);
  }
}

/**
 * Switches a partner on or off. Off: his users cannot sign in (any spelling of the key), his pairs are no longer
 * offered by the channel mirror, nothing else changes. Partner rows are never deleted (history, ledger).
 */
export async function setPartnerActive(db: AccountsDb, input: { partnerId: string; active: boolean }, now: Date = new Date()): Promise<{ id: string; key: string; active: boolean }> {
  const partner = await db.partner.findUnique({ where: { id: input.partnerId }, select: { id: true, key: true, active: true } });
  if (!partner) throw notFound("Partenaire introuvable.");
  if (Boolean(partner.active) === input.active) return { id: String(partner.id), key: String(partner.key), active: input.active };
  await db.partner.update({ where: { id: partner.id }, data: { active: input.active } });
  if (!input.active) {
    // Open sessions of his users end now.
    const users = await db.partnerUser.findMany({ where: { partnerId: input.partnerId }, select: { id: true } });
    for (const u of users) {
      await db.partnerUser.update({ where: { id: u.id }, data: { sessionVersion: { increment: 1 } } });
      await revokeTokens(db, String(u.id), now);
      invalidateSessionCache(String(u.id));
    }
  }
  return { id: String(partner.id), key: String(partner.key), active: input.active };
}
