import { createHash, timingSafeEqual } from "crypto";

/**
 * Helpers of the partner "quick sign-in" (partner key + access code).
 *
 * An access code is ALWAYS required:
 *  - `PARTNER_ACCESS_<KEY>` (key upper-cased, anything but A-Z0-9 turned into "_") is the code of one partner;
 *  - `PARTNER_ACCESS_CODE` is a global code, honoured ONLY when it is explicitly set (non-empty). It opens every
 *    partner, so prefer one code per partner and leave it unset.
 * When neither is set the partner cannot sign in with the quick form (email + password still works).
 */

export const QUICK_LOGIN_MAX_FAILURES = 5;
export const QUICK_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const MAX_TRACKED = 5_000;

export function normalizeKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** The configured access code for this partner key, or null when none is configured (login refused). */
export function resolveAccessCode(partnerKey: string): string | null {
  const perPartner = process.env[`PARTNER_ACCESS_${normalizeKey(partnerKey)}`]?.trim();
  if (perPartner) return perPartner;
  const global = process.env.PARTNER_ACCESS_CODE?.trim();
  return global || null;
}

/** Constant-time comparison: both sides are hashed first so the buffers always have the same length. */
export function accessCodeMatches(expected: string, provided: string | null | undefined): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(String(provided ?? "")).digest();
  return timingSafeEqual(a, b);
}

/**
 * ONE row among the rows that match a key case-insensitively: the UPPERCASE key is the canonical row (the
 * accounts module creates partners under it and the duplicates are merged into it with
 * scripts/partners/merge-partner-duplicate.ts). A lower-case key typed exactly never wins over the upper-case
 * row when both exist; without an upper-case row, the row whose key is exactly what was typed, then the first
 * by key. Never invents a row.
 */
export function pickCanonicalPartner<T extends { key: string }>(rows: T[], typedKey?: string): T | null {
  if (!rows.length) return null;
  const upper = rows.find((r) => r.key === r.key.toUpperCase());
  if (upper) return upper;
  const exact = typedKey ? rows.find((r) => r.key === typedKey) : undefined;
  if (exact) return exact;
  return [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0];
}

/** Client address as set by our reverse proxy (nginx overwrites X-Real-IP; X-Forwarded-For is appended to). */
export function clientIp(headers: Headers): string {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return "unknown";
}

// ── In-memory throttle (per process): 5 failures per 10 minutes per IP + partner key ──

type Entry = { failures: number; since: number };
const attempts = new Map<string, Entry>();

export function throttleKey(ip: string, partnerKey: string): string {
  return `${ip}|${partnerKey.toUpperCase()}`;
}

function prune(now: number) {
  if (attempts.size < MAX_TRACKED) return;
  for (const [k, e] of attempts) if (now - e.since >= QUICK_LOGIN_WINDOW_MS) attempts.delete(k);
  // Still full: drop the oldest entries (Map keeps insertion order).
  for (const k of attempts.keys()) {
    if (attempts.size < MAX_TRACKED) break;
    attempts.delete(k);
  }
}

/** Seconds to wait when this IP + key already failed too often, else 0. */
export function quickLoginRetryAfter(key: string, now: number = Date.now()): number {
  const e = attempts.get(key);
  if (!e) return 0;
  if (now - e.since >= QUICK_LOGIN_WINDOW_MS) {
    attempts.delete(key);
    return 0;
  }
  if (e.failures < QUICK_LOGIN_MAX_FAILURES) return 0;
  return Math.max(1, Math.ceil((e.since + QUICK_LOGIN_WINDOW_MS - now) / 1000));
}

export function recordQuickLoginFailure(key: string, now: number = Date.now()): void {
  const e = attempts.get(key);
  if (!e || now - e.since >= QUICK_LOGIN_WINDOW_MS) {
    prune(now);
    attempts.set(key, { failures: 1, since: now });
    return;
  }
  e.failures += 1;
}

export function clearQuickLoginFailures(key: string): void {
  attempts.delete(key);
}

/** Tests only. */
export function resetQuickLoginThrottle(): void {
  attempts.clear();
}
