import { hashToken, newRawToken } from "./identity";
import type { AccountsDb } from "./types";

/**
 * Invitation and reset links. The raw token exists only in the link; the table keeps its SHA-256.
 * A token works once: consumption is a single conditional UPDATE (`usedAt IS NULL AND expiresAt > now`), so two
 * simultaneous clicks cannot both win.
 */

export type TokenKind = "INVITE" | "RESET";

export type IssuedToken = { raw: string; expiresAt: Date };

/** New token for a user. Older unused tokens of the same kind stop working (a re-sent invitation replaces the first). */
export async function issueToken(
  db: AccountsDb,
  input: { kind: TokenKind; partnerUserId: string; ttlMs: number; createdBy?: string | null; now?: Date }
): Promise<IssuedToken> {
  const now = input.now ?? new Date();
  await db.partnerAuthToken.updateMany({
    where: { partnerUserId: input.partnerUserId, kind: input.kind, usedAt: null },
    data: { usedAt: now },
  });
  const raw = newRawToken();
  const expiresAt = new Date(now.getTime() + input.ttlMs);
  await db.partnerAuthToken.create({
    data: {
      kind: input.kind,
      tokenHash: hashToken(raw),
      partnerUserId: input.partnerUserId,
      expiresAt,
      createdBy: input.createdBy ?? null,
      createdAt: now,
    },
  });
  return { raw, expiresAt };
}

export type TokenInfo = { kind: TokenKind; partnerUserId: string; expiresAt: Date };

const looksLikeToken = (raw: unknown): raw is string => typeof raw === "string" && raw.length >= 20 && raw.length <= 200;

/** Reads a token without using it. Null when unknown, used or expired. */
export async function peekToken(db: AccountsDb, raw: unknown, now: Date = new Date()): Promise<TokenInfo | null> {
  if (!looksLikeToken(raw)) return null;
  const row = await db.partnerAuthToken.findUnique({ where: { tokenHash: hashToken(raw) } });
  if (!row || row.usedAt || new Date(row.expiresAt).getTime() <= now.getTime()) return null;
  return { kind: row.kind as TokenKind, partnerUserId: String(row.partnerUserId), expiresAt: new Date(row.expiresAt) };
}

/** Uses the token. Null when it was unknown, already used, or expired; exactly one caller gets the user id. */
export async function consumeToken(db: AccountsDb, raw: unknown, now: Date = new Date()): Promise<TokenInfo | null> {
  if (!looksLikeToken(raw)) return null;
  const tokenHash = hashToken(raw);
  const claimed = await db.partnerAuthToken.updateMany({
    where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  if (claimed.count !== 1) return null;
  const row = await db.partnerAuthToken.findUnique({ where: { tokenHash } });
  if (!row) return null;
  return { kind: row.kind as TokenKind, partnerUserId: String(row.partnerUserId), expiresAt: new Date(row.expiresAt) };
}

/** Every unused link of a user stops working (password changed, user removed or disabled). */
export async function revokeTokens(db: AccountsDb, partnerUserId: string, now: Date = new Date()): Promise<void> {
  await db.partnerAuthToken.updateMany({ where: { partnerUserId, usedAt: null }, data: { usedAt: now } });
}
