import { conflict, invalid } from "./errors";
import type { AccountsDb } from "./types";

/**
 * Partner keys are created UPPERCASE and are unique whatever the case.
 *
 * There is deliberately NO unique index on lower("key"): production already holds flo/Flo/FLO, ner/Ner/NER,
 * the/The/THE and xnt/XNT, so such an index could not be created. The rule lives here, and creation takes an
 * advisory lock so two staff members cannot both pass the check with different casings.
 */

export const PARTNER_KEY_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,19}$/;
const KEY_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('partner-key-create'))";

/** Uppercase, trimmed, validated (2 to 20 characters: letters, digits, `_` and `-`). */
export function normalizePartnerKey(value: unknown): string {
  const key = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!key) throw invalid("Clé partenaire requise.", "KEY_REQUIRED");
  if (!PARTNER_KEY_PATTERN.test(key)) {
    throw invalid("Clé invalide : 2 à 20 caractères, lettres, chiffres, tiret ou tiret bas.", "KEY_INVALID");
  }
  return key;
}

export type KeyConflict = { id: string; key: string };

/** Every existing partner whose key equals `key` ignoring case. */
export async function findKeyConflicts(db: AccountsDb, key: string): Promise<KeyConflict[]> {
  const rows = await db.partner.findMany({
    where: { key: { equals: key, mode: "insensitive" } },
    select: { id: true, key: true },
    take: 5,
  });
  return rows.map((row) => ({ id: String(row.id), key: String(row.key) }));
}

/** Throws KEY_TAKEN when any partner already uses the key in any case. */
export async function assertPartnerKeyAvailable(db: AccountsDb, key: string): Promise<void> {
  const found = await findKeyConflicts(db, key);
  if (found.length > 0) {
    throw conflict(`La clé ${key} existe déjà (${found.map((f) => f.key).join(", ")}).`, "KEY_TAKEN", {
      existing: found.map((f) => f.key),
    });
  }
}

/**
 * Create a partner with a canonical, unique key. Runs in a transaction behind an advisory lock so the check and
 * the insert cannot interleave with another creation.
 */
export async function createPartnerWithUniqueKey<T>(
  db: AccountsDb,
  input: { key: unknown },
  create: (tx: AccountsDb, key: string) => Promise<T>
): Promise<T> {
  const key = normalizePartnerKey(input.key);
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(KEY_LOCK_SQL);
    await assertPartnerKeyAvailable(tx, key);
    return create(tx, key);
  });
}

/** A proposal for a key from a company or person name: uppercase letters and digits, at most 8 characters. */
export function suggestPartnerKey(name: string): string {
  const base = String(name ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
  const words = base.split(" ").filter(Boolean);
  let key = words.length > 1 ? words.map((w) => w[0]).join("") : (words[0] ?? "");
  if (key.length < 3) key = words.join("").slice(0, 8);
  key = key.slice(0, 8);
  return key.length >= 2 ? key : "PARTNER";
}
