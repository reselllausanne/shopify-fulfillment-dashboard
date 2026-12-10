import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { conflict, invalid, notFound } from "@/lib/warehouse/errors";
import { iso, lockPartnerTx, ts, withTx, type PayoutConn, type PayoutDb } from "./db";
import { formatIban, maskIban } from "./iban";
import { defaultNotifier, type ProfileNotifier } from "./notify";
import { canPromotePending, planProfileChange, profileStatusOf, type ProfileInput, type ProfileRow, type ProfileStatus } from "./profile";

export type { ProfileStatus };

/** Bank details: reads for the partner and for staff, the form, and the staff validation. */

const COLUMNS = Prisma.sql`"iban", "accountHolder", "bic", "addressLine1", "addressLine2", "postalCode", "city", "country", "vatNumber", "verifiedAt", "verifiedBy",
  "pendingIban", "pendingHolder", "pendingBic", "pendingSince", "holdUntil", "updatedAt"`;

function toRow(r: any): ProfileRow {
  return {
    iban: r.iban,
    accountHolder: r.accountHolder,
    bic: r.bic ?? null,
    addressLine1: r.addressLine1 ?? null,
    addressLine2: r.addressLine2 ?? null,
    postalCode: r.postalCode ?? null,
    city: r.city ?? null,
    country: r.country ?? "CH",
    vatNumber: r.vatNumber ?? null,
    verifiedAt: r.verifiedAt ? new Date(r.verifiedAt) : null,
    pendingIban: r.pendingIban ?? null,
    pendingHolder: r.pendingHolder ?? null,
    pendingBic: r.pendingBic ?? null,
    pendingSince: r.pendingSince ? new Date(r.pendingSince) : null,
    holdUntil: r.holdUntil ? new Date(r.holdUntil) : null,
  };
}

/** What a screen needs to show of the details: masked IBANs only, with a status. */
export type ProfileView = {
  status: ProfileStatus;
  accountHolder: string | null;
  ibanMasked: string | null;
  bic: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;
  vatNumber: string | null;
  verifiedAt: string | null;
  pendingIbanMasked: string | null;
  pendingHolder: string | null;
  holdUntil: string | null;
};

export function toProfileView(p: ProfileRow | null, now: Date): ProfileView {
  return {
    status: profileStatusOf(p, now),
    accountHolder: p?.accountHolder ?? null,
    ibanMasked: p ? maskIban(p.iban) : null,
    bic: p?.bic ?? null,
    addressLine1: p?.addressLine1 ?? null,
    addressLine2: p?.addressLine2 ?? null,
    postalCode: p?.postalCode ?? null,
    city: p?.city ?? null,
    country: p?.country ?? null,
    vatNumber: p?.vatNumber ?? null,
    verifiedAt: iso(p?.verifiedAt),
    pendingIbanMasked: p?.pendingIban ? maskIban(p.pendingIban) : null,
    pendingHolder: p?.pendingHolder ?? null,
    holdUntil: iso(p?.holdUntil),
  };
}

export async function getProfile(conn: PayoutConn, partnerId: string): Promise<ProfileRow | null> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`SELECT ${COLUMNS} FROM "PartnerPayoutProfile" WHERE "partnerId" = ${partnerId}`);
  return rows[0] ? toRow(rows[0]) : null;
}

/** Saves the form of a depositor. The new IBAN of a verified profile waits 48 h; staff and partner are told. */
export async function saveProfile(
  db: PayoutDb,
  partnerId: string,
  input: ProfileInput,
  opts: { now: Date; notifier?: ProfileNotifier }
): Promise<{ view: ProfileView; kind: "CREATED" | "CHANGE_HELD" | "DETAILS_ONLY" }> {
  const result = await withTx(db, async (tx) => {
    const partner = await tx.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`SELECT "id", "name" FROM "Partner" WHERE "id" = ${partnerId} AND "active" = true`);
    if (!partner[0]) throw notFound("Partenaire");
    await lockPartnerTx(tx, partnerId);
    const current = await getProfile(tx, partnerId);
    const plan = planProfileChange(current, input, opts.now);
    if (!plan.ok) throw invalid("Coordonnées invalides.", { errors: plan.errors });
    const s = plan.set;
    if (!current) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "PartnerPayoutProfile" ("id", "partnerId", "accountHolder", "iban", "bic", "addressLine1", "addressLine2", "postalCode", "city", "country", "vatNumber")
        VALUES (${randomUUID()}, ${partnerId}, ${s.accountHolder}, ${s.iban}, ${s.bic ?? null}, ${s.addressLine1 ?? null}, ${s.addressLine2 ?? null}, ${s.postalCode ?? null},
                ${s.city ?? null}, ${s.country ?? "CH"}, ${s.vatNumber ?? null})`);
    } else if (plan.kind === "CHANGE_HELD") {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "PartnerPayoutProfile" SET "addressLine1" = ${s.addressLine1 ?? null}, "addressLine2" = ${s.addressLine2 ?? null}, "postalCode" = ${s.postalCode ?? null},
          "city" = ${s.city ?? null}, "country" = ${s.country ?? "CH"}, "vatNumber" = ${s.vatNumber ?? null},
          "pendingIban" = ${s.pendingIban}, "pendingHolder" = ${s.pendingHolder}, "pendingBic" = ${s.pendingBic ?? null},
          "pendingSince" = ${ts(s.pendingSince as Date)}, "holdUntil" = ${ts(s.holdUntil as Date)}, "updatedAt" = now()
        WHERE "partnerId" = ${partnerId}`);
    } else if (plan.kind === "CREATED") {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "PartnerPayoutProfile" SET "accountHolder" = ${s.accountHolder}, "iban" = ${s.iban}, "bic" = ${s.bic ?? null}, "addressLine1" = ${s.addressLine1 ?? null},
          "addressLine2" = ${s.addressLine2 ?? null}, "postalCode" = ${s.postalCode ?? null}, "city" = ${s.city ?? null}, "country" = ${s.country ?? "CH"},
          "vatNumber" = ${s.vatNumber ?? null}, "pendingIban" = NULL, "pendingHolder" = NULL, "pendingBic" = NULL, "pendingSince" = NULL, "holdUntil" = NULL, "updatedAt" = now()
        WHERE "partnerId" = ${partnerId}`);
    } else {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "PartnerPayoutProfile" SET "bic" = ${s.bic ?? null}, "addressLine1" = ${s.addressLine1 ?? null}, "addressLine2" = ${s.addressLine2 ?? null},
          "postalCode" = ${s.postalCode ?? null}, "city" = ${s.city ?? null}, "country" = ${s.country ?? "CH"}, "vatNumber" = ${s.vatNumber ?? null}, "updatedAt" = now()
        WHERE "partnerId" = ${partnerId}`);
    }
    const saved = (await getProfile(tx, partnerId)) as ProfileRow;
    const recipients = plan.alert
      ? (await tx.$queryRaw<{ email: string }[]>(Prisma.sql`SELECT "email" FROM "PartnerUser" WHERE "partnerId" = ${partnerId} ORDER BY "createdAt" LIMIT 20`)).map((u) => u.email)
      : [];
    return { saved, kind: plan.kind, alert: plan.alert, name: partner[0].name, recipients };
  });
  if (result.alert) {
    const shown = result.kind === "CHANGE_HELD" ? (result.saved.pendingIban as string) : result.saved.iban;
    try {
      await (opts.notifier ?? defaultNotifier)({ partnerId, partnerName: result.name, kind: result.kind, iban: shown, holdUntil: result.saved.holdUntil, recipients: result.recipients });
    } catch {
      // A notice that cannot leave never undoes the change.
    }
  }
  return { view: toProfileView(result.saved, opts.now), kind: result.kind };
}

/**
 * A person validates the details: the first IBAN, or a change once its 48 h are over. Records who and when;
 * only then can the depositor be paid.
 */
export async function verifyProfile(db: PayoutDb, partnerId: string, input: { actor: string; now: Date }): Promise<ProfileView> {
  return withTx(db, async (tx) => {
    await lockPartnerTx(tx, partnerId);
    const cur = await getProfile(tx, partnerId);
    if (!cur) throw notFound("Coordonnées bancaires");
    if (cur.pendingIban) {
      const can = canPromotePending(cur, input.now);
      if (!can.ok) throw conflict("CONFLICT", can.reason);
      await tx.$executeRaw(Prisma.sql`
        UPDATE "PartnerPayoutProfile" SET "iban" = "pendingIban", "accountHolder" = coalesce("pendingHolder", "accountHolder"), "bic" = "pendingBic",
          "pendingIban" = NULL, "pendingHolder" = NULL, "pendingBic" = NULL, "pendingSince" = NULL, "holdUntil" = NULL,
          "verifiedAt" = ${ts(input.now)}, "verifiedBy" = ${input.actor}, "updatedAt" = now() WHERE "partnerId" = ${partnerId}`);
    } else {
      if (cur.verifiedAt) return toProfileView(cur, input.now);
      await tx.$executeRaw(Prisma.sql`UPDATE "PartnerPayoutProfile" SET "verifiedAt" = ${ts(input.now)}, "verifiedBy" = ${input.actor}, "updatedAt" = now() WHERE "partnerId" = ${partnerId}`);
    }
    return toProfileView((await getProfile(tx, partnerId)) as ProfileRow, input.now);
  });
}

/** Refuses a pending change (it was not the depositor): the verified details stay as they were. */
export async function rejectPendingChange(db: PayoutDb, partnerId: string, input: { actor: string; now: Date }): Promise<ProfileView> {
  return withTx(db, async (tx) => {
    await lockPartnerTx(tx, partnerId);
    const cur = await getProfile(tx, partnerId);
    if (!cur) throw notFound("Coordonnées bancaires");
    if (!cur.pendingIban) throw conflict("CONFLICT", "Aucun changement en attente.");
    await tx.$executeRaw(Prisma.sql`
      UPDATE "PartnerPayoutProfile" SET "pendingIban" = NULL, "pendingHolder" = NULL, "pendingBic" = NULL, "pendingSince" = NULL, "holdUntil" = NULL, "updatedAt" = now()
      WHERE "partnerId" = ${partnerId}`);
    return toProfileView((await getProfile(tx, partnerId)) as ProfileRow, input.now);
  });
}

/** Staff only: the IBAN in the form a person can compare with a bank letter. */
export async function staffProfileDetail(conn: PayoutConn, partnerId: string, now: Date): Promise<ProfileView & { iban: string | null; pendingIban: string | null }> {
  const p = await getProfile(conn, partnerId);
  return { ...toProfileView(p, now), iban: p ? formatIban(p.iban) : null, pendingIban: p?.pendingIban ? formatIban(p.pendingIban) : null };
}
