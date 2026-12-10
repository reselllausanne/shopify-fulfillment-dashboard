import { createHash, createHmac, randomBytes } from "crypto";
import type { RequestMeta } from "./types";

/**
 * Who is calling, without storing it: IPs and emails are kept as keyed hashes (HMAC-SHA256), enough to count
 * attempts and to recognise a repeat, not enough to read an address back.
 */

function pepper(): string {
  const raw =
    process.env.PARTNER_AUDIT_PEPPER ||
    process.env.PARTNER_JWT_SECRET ||
    process.env.JWT_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.SESSION_SECRET ||
    "partner-audit-local-dev-pepper";
  return raw.trim();
}

function keyed(label: string, value: string): string {
  return createHmac("sha256", pepper()).update(`${label}:${value}`).digest("hex").slice(0, 40);
}

export const hashIp = (ip: string): string => keyed("ip", ip.trim().toLowerCase() || "unknown");
export const hashEmail = (email: string): string => keyed("email", email.trim().toLowerCase());

/**
 * nginx overwrites `X-Real-IP` with the socket address (deploy/nginx/*.conf); that is the one trusted source.
 * Otherwise the LAST `X-Forwarded-For` entry is the one our own proxy appended (the first ones are client-supplied).
 */
export function clientIp(headers: Pick<Headers, "get">): string {
  const real = String(headers.get("x-real-ip") ?? "").trim();
  if (real) return real.slice(0, 64);
  const forwarded = String(headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (forwarded.length > 0) return forwarded[forwarded.length - 1].slice(0, 64);
  return "unknown";
}

export function requestMeta(headers: Pick<Headers, "get">): RequestMeta {
  const ua = String(headers.get("user-agent") ?? "").trim();
  return { ip: clientIp(headers), userAgent: ua ? ua.slice(0, 300) : null };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Lower-cased, trimmed address, or null when it is not an email. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

/** 32 random bytes, base64url: the secret that goes into a link. */
export function newRawToken(): string {
  return randomBytes(32).toString("base64url");
}

/** What is stored for a token: its SHA-256. A leaked table does not give working links. */
export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}
