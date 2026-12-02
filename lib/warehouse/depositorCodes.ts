import { Prisma } from "@prisma/client";
import { ownDepositorCode } from "./config";
import type { WarehouseConn, WarehouseDb } from "./db";
import { WarehouseError, conflict, invalid, isUniqueViolation, notFound } from "./errors";
import { runOperation, type OperationResult } from "./operations";
import type { ActorContext } from "./types";

/**
 * W-52 — 3-letter depositor code printed discreetly on every pair label, so a pair is recognised by its owner at a glance.
 *
 * - A partner has one code (table `WarehouseDepositorCode`, unique across all partners, active or not: a reprint of an
 *   old label never shows a code that now belongs to someone else). Admin-editable with a uniqueness check.
 * - The shop's own pairs (ownerKind OWN) use `ownDepositorCode()` (default STX). Pairs of unknown owner print no code.
 * - Codes without a row are assigned on first use (label or screen) with the same deterministic rule as the migration
 *   backfill (`suggestDepositorCode`).
 * Pure helpers on top, database on the bottom. The QR content never changes.
 */

export const DEPOSITOR_CODE_RE = /^[A-Z]{3}$/;
/** Never given to a partner: STX = own stock (see `ownDepositorCode`), NER = the NER supplier. */
const ALWAYS_RESERVED = ["STX", "NER"];

export function reservedDepositorCodes(): string[] {
  return [...new Set([...ALWAYS_RESERVED, ownDepositorCode()])];
}

/** Uppercase letters A-Z only (accents folded): "Étienne-Müller 2" → "ETIENNEMULLER". */
export function lettersOf(text: unknown): string {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
}

export type DepositorCodeCheck = { ok: true; code: string } | { ok: false; message: string };

/** Format check only (3 letters A-Z, case-insensitive input). Reserved / taken codes are checked by the caller. */
export function normalizeDepositorCode(raw: unknown): DepositorCodeCheck {
  const code = String(raw ?? "").trim().toUpperCase();
  if (!DEPOSITOR_CODE_RE.test(code)) {
    return { ok: false, message: "Le code déposant fait exactement 3 lettres de A à Z (sans chiffre ni accent), par exemple TON." };
  }
  return { ok: true, code };
}

/** n-th candidate for a 3-letter base: n=0 base; 1..26 first two + A..Z; 27..702 first + AA..ZZ; then AAA..ZZZ. Mirrors the migration. */
export function candidateCodeAt(base: string, n: number): string {
  const b = base.padEnd(3, "X");
  const A = 65;
  if (n === 0) return b.slice(0, 3);
  if (n <= 26) return b.slice(0, 2) + String.fromCharCode(A + n - 1);
  if (n <= 702) return b[0] + String.fromCharCode(A + Math.floor((n - 27) / 26)) + String.fromCharCode(A + ((n - 27) % 26));
  const m = n - 703;
  return String.fromCharCode(A + Math.floor(m / 676)) + String.fromCharCode(A + (Math.floor(m / 26) % 26)) + String.fromCharCode(A + (m % 26));
}

/** Base letters of a partner: its key, completed with the name when shorter than 3, padded with X. */
export function depositorCodeBase(partner: { key: string; name: string }): string {
  let l = lettersOf(partner.key);
  if (l.length < 3) l += lettersOf(partner.name);
  return l.padEnd(3, "X");
}

/**
 * Deterministic suggestion: TONY → TON; if taken TOA, TOB… (first two letters + A..Z), then T + AA.., then AAA..ZZZ.
 * `taken` = codes of the other partners; reserved codes are always skipped. Returns null only if all 17 576 codes are gone.
 */
export function suggestDepositorCode(partner: { key: string; name: string }, taken: Iterable<string>, reserved: string[] = reservedDepositorCodes()): string | null {
  const blocked = new Set<string>([...reserved, ...taken].map((c) => String(c).toUpperCase()));
  const base = depositorCodeBase(partner);
  for (let n = 0; n < 17576 + 703; n += 1) {
    const c = candidateCodeAt(base, n);
    if (!blocked.has(c)) return c;
  }
  return null;
}

// ───────────────────────────── database ─────────────────────────────

type PartnerRow = { id: string; key: string; name: string };

/**
 * Suggestion against the database without reading every code: candidates are checked 64 at a time (`code = ANY(...)`),
 * so the cost stays flat however many partners exist. Same order as `suggestDepositorCode` / the migration backfill.
 */
async function suggestFree(conn: WarehouseConn, partner: { key: string; name: string }, exceptPartnerId?: string, skipFree = 0): Promise<string | null> {
  const base = depositorCodeBase(partner);
  const reserved = new Set(reservedDepositorCodes());
  for (let from = 0; from < 17576 + 703; from += 64) {
    const batch: string[] = [];
    for (let n = from; n < Math.min(from + 64, 17576 + 703); n += 1) {
      const c = candidateCodeAt(base, n);
      if (!reserved.has(c)) batch.push(c);
    }
    const rows = await conn.$queryRaw<{ code: string }[]>(Prisma.sql`
      SELECT "code" FROM "WarehouseDepositorCode" WHERE "code" = ANY(${batch}::text[]) ${exceptPartnerId ? Prisma.sql`AND "partnerId" <> ${exceptPartnerId}` : Prisma.empty}`);
    const taken = new Set(rows.map((r) => r.code));
    const frees = batch.filter((c) => !taken.has(c));
    if (frees.length > skipFree) return frees[skipFree];
    skipFree -= frees.length;
  }
  return null;
}

async function loadPartner(conn: WarehouseConn, partnerId: string): Promise<PartnerRow> {
  const rows = await conn.$queryRaw<PartnerRow[]>(Prisma.sql`SELECT "id", "key", "name" FROM "Partner" WHERE "id" = ${partnerId}`);
  if (!rows[0]) throw notFound("Partenaire");
  return rows[0];
}

export async function getDepositorCode(conn: WarehouseConn, partnerId: string): Promise<string | null> {
  const rows = await conn.$queryRaw<{ code: string }[]>(Prisma.sql`SELECT "code" FROM "WarehouseDepositorCode" WHERE "partnerId" = ${partnerId}`);
  return rows[0]?.code ?? null;
}

/** The partner's code; assigned now (deterministic suggestion) when it has none. Safe under concurrency (ON CONFLICT DO NOTHING + re-read). */
export async function ensureDepositorCode(conn: WarehouseConn, partnerId: string): Promise<string> {
  const existing = await getDepositorCode(conn, partnerId);
  if (existing) return existing;
  const partner = await loadPartner(conn, partnerId);
  // First assignments are serialized (held until the end of the surrounding transaction, which is short). Without a
  // surrounding transaction the lock lasts one statement: the retries below still converge.
  await conn.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('warehouse-depositor-code'))`);
  const again = await getDepositorCode(conn, partnerId);
  if (again) return again;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    // A lost race means someone else took a candidate: later attempts spread over the next free candidates.
    const code = await suggestFree(conn, partner, undefined, attempt === 0 ? 0 : Math.floor(Math.random() * attempt * 2));
    if (!code) throw new WarehouseError("CONFLICT", "Plus aucun code déposant libre.", 409, { exhausted: true });
    await conn.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseDepositorCode" ("partnerId", "code") VALUES (${partnerId}, ${code}) ON CONFLICT DO NOTHING`);
    const now = await getDepositorCode(conn, partnerId);
    if (now) return now;
  }
  throw new WarehouseError("CONFLICT", "Code déposant : trop de collisions, réessayer.", 409, { retryable: true });
}

/** Code to print for an owner at render time: OWN → configured own code, PARTNER → its code, UNKNOWN → none. */
export async function resolveOwnerCode(conn: WarehouseConn, owner: { ownerKind: string; ownerPartnerId: string | null }): Promise<string | null> {
  if (owner.ownerKind === "OWN") return ownDepositorCode();
  if (owner.ownerKind === "PARTNER" && owner.ownerPartnerId) {
    try {
      return await ensureDepositorCode(conn, owner.ownerPartnerId);
    } catch (err) {
      // All 17 576 codes taken: the label is still printed, without a code (never a blocked label).
      if (err instanceof WarehouseError && err.details?.exhausted) return null;
      throw err;
    }
  }
  return null;
}

export type DepositorCodeInfo = { partnerId: string; code: string | null; suggestion: string | null; ownCode: string; reserved: string[]; pairsHeld: number };

/** For the staff editor: current code (null = not assigned yet), the suggestion that would be assigned, the reserved codes. */
export async function getDepositorCodeInfo(conn: WarehouseConn, partnerId: string): Promise<DepositorCodeInfo> {
  const partner = await loadPartner(conn, partnerId);
  const code = await getDepositorCode(conn, partnerId);
  const held = await conn.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehouseUnit" WHERE "ownerPartnerId" = ${partnerId} AND "ownerKind" = 'PARTNER' AND "presence" <> 'OUT'`);
  return {
    partnerId,
    code,
    suggestion: await suggestFree(conn, partner, partnerId),
    ownCode: ownDepositorCode(),
    reserved: reservedDepositorCodes(),
    pairsHeld: held[0]?.n ?? 0,
  };
}

export type SetDepositorCodeInput = { opKey: string; partnerId: string; code: string; confirmRelabel?: boolean };

/**
 * Admin sets / changes the code. Refused: bad format, reserved code, code of another partner (named). Changing a code that
 * pairs in stock already carry on their printed label needs `confirmRelabel` (those labels must be reprinted).
 */
export async function setDepositorCode(
  db: WarehouseDb,
  input: SetDepositorCodeInput,
  ctx: ActorContext
): Promise<OperationResult<{ partnerId: string; code: string; previous: string | null; pairsToReprint: number }>> {
  if (ctx.role !== "admin" && ctx.role !== "system") throw new WarehouseError("FORBIDDEN", "Code déposant : réservé au gestionnaire.", 403);
  const checked = normalizeDepositorCode(input.code);
  if (!checked.ok) throw invalid(checked.message);
  const code = checked.code;
  if (reservedDepositorCodes().includes(code)) {
    throw invalid(`Le code ${code} est réservé (stock propre ou fournisseur) : choisir un autre code.`, { code });
  }
  return runOperation(db, { opKey: input.opKey, kind: "DEPOSITOR_CODE_SET", request: { partnerId: input.partnerId, code, confirmRelabel: Boolean(input.confirmRelabel) }, ctx }, async (tx) => {
    await loadPartner(tx, input.partnerId);
    const other = await tx.$queryRaw<{ name: string }[]>(Prisma.sql`
      SELECT p."name" FROM "WarehouseDepositorCode" w JOIN "Partner" p ON p."id" = w."partnerId"
      WHERE w."code" = ${code} AND w."partnerId" <> ${input.partnerId}`);
    if (other[0]) throw conflict("CONFLICT", `Le code ${code} est déjà celui de ${other[0].name} : un code ne sert qu'à un déposant.`, { code, owner: other[0].name });
    const previous = await getDepositorCode(tx, input.partnerId);
    const held = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM "WarehouseUnit" WHERE "ownerPartnerId" = ${input.partnerId} AND "ownerKind" = 'PARTNER' AND "presence" <> 'OUT'`);
    const pairsToReprint = previous && previous !== code ? (held[0]?.n ?? 0) : 0;
    if (pairsToReprint > 0 && !input.confirmRelabel) {
      throw conflict(
        "CONFIRMATION_REQUIRED",
        `${pairsToReprint} paire${pairsToReprint > 1 ? "s" : ""} en stock porte${pairsToReprint > 1 ? "nt" : ""} déjà le code ${previous} sur son étiquette : confirmer le changement, puis réimprimer.`,
        { previous, code, pairsToReprint }
      );
    }
    try {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseDepositorCode" ("partnerId", "code") VALUES (${input.partnerId}, ${code})
        ON CONFLICT ("partnerId") DO UPDATE SET "code" = EXCLUDED."code", "updatedAt" = now()`);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("CONFLICT", `Le code ${code} vient d'être pris : en choisir un autre.`, { code });
      throw err;
    }
    return { partnerId: input.partnerId, code, previous, pairsToReprint };
  });
}
