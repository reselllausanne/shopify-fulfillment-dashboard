import { createHash, pbkdf2 as pbkdf2Cb, randomBytes, scrypt as scryptCb, timingSafeEqual } from "crypto";

/**
 * Password hashing for partner accounts: Node's built-in scrypt (no bcrypt/argon2 in the dependencies).
 *
 *   scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>
 *
 * Verification is constant-time. Rows created before accounts existed may hold the formats of
 * `app/lib/passwords.ts` (pbkdf2, "salt:hash", "plain:"): they still verify and are upgraded on the next login.
 * An unknown format never verifies (the placeholder stored for an invited user matches nothing).
 */

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const SCRYPT_PREFIX = "scrypt$";

/** Stored for a user who has not set a password yet. No password verifies against it. */
export const UNUSABLE_PASSWORD_HASH = "unusable$invited";

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

function scryptAsync(password: string, salt: Buffer, keyLength: number, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keyLength, { N: n, r, p, maxmem: 256 * n * r }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function pbkdf2Async(password: string, salt: string, iterations: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    pbkdf2Cb(password, salt, iterations, 32, "sha256", (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `${SCRYPT_PREFIX}${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time string equality (both sides hashed first, so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export type PasswordCheck = { ok: boolean; needsRehash: boolean };

export async function verifyPasswordHash(password: string, stored: string | null | undefined): Promise<PasswordCheck> {
  const fail: PasswordCheck = { ok: false, needsRehash: false };
  if (!stored || typeof stored !== "string") return fail;
  try {
    if (stored.startsWith(SCRYPT_PREFIX)) {
      const [, nRaw, rRaw, pRaw, saltB64, hashB64] = stored.split("$");
      const n = Number.parseInt(nRaw ?? "", 10);
      const r = Number.parseInt(rRaw ?? "", 10);
      const p = Number.parseInt(pRaw ?? "", 10);
      if (!n || !r || !p || !saltB64 || !hashB64) return fail;
      // Bound the parameters read from the row: a corrupted value must not exhaust memory.
      if (n > 1 << 17 || r > 16 || p > 4) return fail;
      const expected = Buffer.from(hashB64, "base64");
      if (expected.length < 16 || expected.length > 128) return fail;
      const derived = await scryptAsync(password, Buffer.from(saltB64, "base64"), expected.length, n, r, p);
      const ok = timingSafeEqual(expected, derived);
      return { ok, needsRehash: ok && (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P || expected.length !== KEY_LENGTH) };
    }
    if (stored.startsWith("pbkdf2$")) {
      const [, iterRaw, salt, hash] = stored.split("$");
      const iterations = Number.parseInt(iterRaw ?? "", 10);
      if (!iterations || iterations > 2_000_000 || !salt || !hash) return fail;
      const expected = Buffer.from(hash, "hex");
      if (expected.length !== 32) return fail;
      const ok = timingSafeEqual(expected, await pbkdf2Async(password, salt, iterations));
      return { ok, needsRehash: ok };
    }
    if (stored.startsWith("plain:")) {
      const ok = safeEqual(password, stored.slice("plain:".length));
      return { ok, needsRehash: ok };
    }
    if (stored.includes(":")) {
      const [salt, hash] = stored.split(":");
      if (!salt || !hash) return fail;
      const expected = Buffer.from(hash, "hex");
      if (expected.length !== 32) return fail;
      const ok = timingSafeEqual(expected, await pbkdf2Async(password, salt, 120000));
      return { ok, needsRehash: ok };
    }
  } catch {
    return fail;
  }
  return fail;
}

let dummyHash: Promise<string> | null = null;

/**
 * Spend the cost of a real verification when there is nothing to verify (unknown email, locked account), so the
 * response time does not tell whether the account exists.
 */
export async function burnVerification(password: string): Promise<void> {
  dummyHash ??= hashPassword("dummy-password-for-timing");
  await verifyPasswordHash(password, await dummyHash);
}

export type PasswordProblem = { code: string; message: string };

/** Length and simple-pattern rules; no composition rules (length matters more than symbols). */
export function checkPasswordStrength(password: unknown, context: { email?: string | null } = {}): PasswordProblem | null {
  if (typeof password !== "string" || password.length === 0) return { code: "PASSWORD_REQUIRED", message: "Mot de passe requis." };
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { code: "PASSWORD_TOO_SHORT", message: `Le mot de passe doit contenir au moins ${PASSWORD_MIN_LENGTH} caractères.` };
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return { code: "PASSWORD_TOO_LONG", message: `Le mot de passe ne peut pas dépasser ${PASSWORD_MAX_LENGTH} caractères.` };
  }
  if (new Set(password).size < 4) return { code: "PASSWORD_TOO_SIMPLE", message: "Ce mot de passe est trop simple." };
  const lowered = password.toLowerCase();
  const email = String(context.email ?? "").trim().toLowerCase();
  if (email && (lowered === email || lowered === email.split("@")[0])) {
    return { code: "PASSWORD_TOO_SIMPLE", message: "Le mot de passe ne peut pas être votre adresse e-mail." };
  }
  if (["password", "motdepasse", "123456789", "azertyuiop", "qwertyuiop"].some((weak) => lowered.includes(weak))) {
    return { code: "PASSWORD_TOO_SIMPLE", message: "Ce mot de passe est trop courant." };
  }
  return null;
}
