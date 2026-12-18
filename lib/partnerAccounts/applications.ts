import { AccountError, conflict, invalid, notFound } from "./errors";
import { hashIp, normalizeEmail } from "./identity";
import { dispatchInvitation, prepareInvitation, type Deps, type InvitationResult } from "./invitations";
import { createDefaultAgreement } from "./defaultAgreement";
import { createPartnerWithUniqueKey, suggestPartnerKey } from "./keys";
import { APPLICATION_CATEGORIES, APPLICATION_KINDS, APPLICATION_VOLUMES } from "./applicationOptions";
import { APPLICATION_MAX_PER_IP_PER_HOUR, type AccountsDb, type RequestMeta } from "./types";

export { APPLICATION_CATEGORIES, APPLICATION_KINDS, APPLICATION_VOLUMES, CATEGORY_LABELS, VOLUME_LABELS } from "./applicationOptions";

/**
 * Applications to become a depositor. A public form stores a row; nothing else happens until a staff member
 * accepts (the partner and its OWNER invitation are created then) or refuses. There is no automatic acceptance.
 */

const PHONE_PATTERN = /^[+0-9][0-9 ().\-/]{5,29}$/;
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

export type ApplicationInput = {
  kind?: unknown;
  companyName?: unknown;
  contactName?: unknown;
  email?: unknown;
  phone?: unknown;
  expectedVolume?: unknown;
  categories?: unknown;
  note?: unknown;
  /** Honeypot: a person never fills it. */
  website?: unknown;
};

/** Always answers "received" for a well-formed form, whether stored or silently dropped (bot, duplicate). */
export async function submitApplication(
  db: AccountsDb,
  input: ApplicationInput,
  meta: RequestMeta,
  now: Date = new Date()
): Promise<{ accepted: true }> {
  const kind = APPLICATION_KINDS.find((k) => k === input.kind);
  if (!kind) throw invalid("Indiquez si vous êtes une entreprise ou un particulier.", "KIND_INVALID");
  const companyName = text(input.companyName, 120);
  if (kind === "COMPANY" && companyName.length < 2) throw invalid("Nom de l'entreprise requis.", "COMPANY_REQUIRED");
  const contactName = text(input.contactName, 120);
  if (contactName.length < 2) throw invalid("Nom du contact requis.", "CONTACT_REQUIRED");
  const email = normalizeEmail(input.email);
  if (!email) throw invalid("Adresse e-mail invalide.", "EMAIL_INVALID");
  const phone = text(input.phone, 30);
  if (!PHONE_PATTERN.test(phone)) throw invalid("Numéro de téléphone invalide.", "PHONE_INVALID");
  const expectedVolume = APPLICATION_VOLUMES.find((v) => v === input.expectedVolume);
  if (!expectedVolume) throw invalid("Indiquez le volume attendu.", "VOLUME_INVALID");
  const categories = Array.isArray(input.categories)
    ? APPLICATION_CATEGORIES.filter((c) => (input.categories as unknown[]).includes(c))
    : [];
  if (categories.length === 0) throw invalid("Choisissez au moins une catégorie.", "CATEGORIES_REQUIRED");
  const note = text(input.note, 1000) || null;

  if (typeof input.website === "string" && input.website.trim() !== "") return { accepted: true };

  const ipHash = hashIp(meta.ip);
  const recent = await db.partnerApplication.count({
    where: { ipHash, createdAt: { gte: new Date(now.getTime() - 60 * 60 * 1000) } },
  });
  if (recent >= APPLICATION_MAX_PER_IP_PER_HOUR) {
    throw new AccountError("RATE_LIMITED", "Trop de demandes depuis cette adresse. Réessayez plus tard.", 429);
  }

  const pending = await db.partnerApplication.findFirst({
    where: { email: { equals: email, mode: "insensitive" }, status: "PENDING" },
    select: { id: true },
  });
  if (pending) return { accepted: true };
  const hasAccount = await db.partnerUser.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
  if (hasAccount) return { accepted: true };

  await db.partnerApplication.create({
    data: {
      kind,
      companyName: companyName || null,
      contactName,
      email,
      phone,
      expectedVolume,
      categories,
      note,
      status: "PENDING",
      ipHash,
      userAgent: meta.userAgent,
      createdAt: now,
    },
  });
  return { accepted: true };
}

export type ApplicationRow = {
  id: string;
  kind: string;
  companyName: string | null;
  contactName: string;
  email: string;
  phone: string;
  expectedVolume: string;
  categories: string[];
  note: string | null;
  status: string;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  partnerId: string | null;
  suggestedKey: string;
};

const iso = (v: unknown): string | null => (v ? new Date(v as string | Date).toISOString() : null);

function toRow(a: Record<string, any>): ApplicationRow {
  return {
    id: String(a.id),
    kind: String(a.kind),
    companyName: a.companyName ?? null,
    contactName: String(a.contactName),
    email: String(a.email),
    phone: String(a.phone),
    expectedVolume: String(a.expectedVolume),
    categories: Array.isArray(a.categories) ? a.categories.map(String) : [],
    note: a.note ?? null,
    status: String(a.status),
    createdAt: iso(a.createdAt) as string,
    decidedAt: iso(a.decidedAt),
    decidedBy: a.decidedBy ?? null,
    decisionNote: a.decisionNote ?? null,
    partnerId: a.partnerId ?? null,
    suggestedKey: suggestPartnerKey(a.companyName || a.contactName),
  };
}

export async function listApplications(db: AccountsDb, input: { status?: string | null; limit?: number } = {}): Promise<ApplicationRow[]> {
  const status = ["PENDING", "ACCEPTED", "REFUSED"].includes(String(input.status)) ? String(input.status) : null;
  const rows = await db.partnerApplication.findMany({
    where: status ? { status } : {},
    orderBy: [{ createdAt: "desc" }],
    take: Math.min(Math.max(input.limit ?? 100, 1), 200),
  });
  return rows.map(toRow);
}

export type AcceptResult = { partner: { id: string; key: string; name: string }; invitation: InvitationResult };

/**
 * Accept: claims the application (PENDING -> ACCEPTED in one conditional update), creates the partner under a
 * canonical UPPERCASE key (refused when it exists in any case) and the OWNER invitation, all in one transaction.
 * The email goes out after the commit; when it cannot, the link comes back for the staff member.
 */
export async function acceptApplication(
  db: AccountsDb,
  input: { id: string; key?: unknown; name?: unknown; decidedBy: string },
  deps: Deps = {}
): Promise<AcceptResult> {
  const now = deps.now ?? new Date();
  const application = await db.partnerApplication.findUnique({ where: { id: input.id } });
  if (!application) throw notFound("Candidature introuvable.");
  if (application.status !== "PENDING") throw conflict("Cette candidature a déjà été traitée.", "ALREADY_DECIDED");

  const name = text(input.name, 120) || String(application.companyName || application.contactName);
  const keySource = typeof input.key === "string" && input.key.trim() ? input.key : suggestPartnerKey(name);

  const { partner, prepared } = await createPartnerWithUniqueKey(db, { key: keySource }, async (tx, key) => {
    const claimed = await tx.partnerApplication.updateMany({
      where: { id: input.id, status: "PENDING" },
      data: { status: "ACCEPTED", decidedAt: now, decidedBy: input.decidedBy.slice(0, 120) },
    });
    if (claimed.count !== 1) throw conflict("Cette candidature a déjà été traitée.", "ALREADY_DECIDED");
    const created = await tx.partner.create({
      data: { key, name, active: true, contactEmail: String(application.email), contactName: String(application.contactName) },
      select: { id: true, key: true, name: true },
    });
    const prepared = await prepareInvitation(
      tx,
      { partnerId: String(created.id), email: application.email, name: application.contactName, role: "OWNER", inviter: { kind: "staff", label: input.decidedBy } },
      now
    );
    await tx.partnerApplication.update({ where: { id: input.id }, data: { partnerId: String(created.id) } });
    // Without an ACTIVE agreement nothing of his can be sold or received: version 1 with the defaults, to adjust.
    await createDefaultAgreement(tx, String(created.id), now);
    return { partner: created, prepared };
  });
  const invitation = await dispatchInvitation(prepared, deps);
  return { partner: { id: String(partner.id), key: String(partner.key), name: String(partner.name) }, invitation };
}

export async function refuseApplication(
  db: AccountsDb,
  input: { id: string; note?: unknown; decidedBy: string },
  now: Date = new Date()
): Promise<void> {
  const note = text(input.note, 500) || null;
  const claimed = await db.partnerApplication.updateMany({
    where: { id: input.id, status: "PENDING" },
    data: { status: "REFUSED", decidedAt: now, decidedBy: input.decidedBy.slice(0, 120), decisionNote: note },
  });
  if (claimed.count === 1) return;
  const exists = await db.partnerApplication.findUnique({ where: { id: input.id }, select: { id: true } });
  if (!exists) throw notFound("Candidature introuvable.");
  throw conflict("Cette candidature a déjà été traitée.", "ALREADY_DECIDED");
}
