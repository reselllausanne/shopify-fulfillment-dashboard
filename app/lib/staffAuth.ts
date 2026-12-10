import { jwtVerify } from "jose";
import type { NextRequest } from "next/server";
import { openAccessRole } from "./openAccess";

export type StaffRole = "admin" | "logistics";

const STAFF_AUTH_COOKIE = "auth_token";

function normalizeRole(value: unknown): StaffRole | null {
  if (value === "admin" || value === "logistics") return value;
  return null;
}

function resolveJwtSecretBytes(): Uint8Array | null {
  const raw = String(process.env.JWT_SECRET || "").trim();
  if (!raw) return null;
  return new TextEncoder().encode(raw);
}

/** Warehouse Macs on the local database: nobody types a password and nobody has to name themselves first. */
export function isOpenAccess(): boolean {
  return openAccessRole() !== null;
}

export async function getStaffRoleFromRequest(req: NextRequest): Promise<StaffRole | null> {
  const open = openAccessRole();
  if (open) return open === "sav" ? null : open;
  const token = req.cookies.get(STAFF_AUTH_COOKIE)?.value;
  if (!token) return null;
  const secret = resolveJwtSecretBytes();
  if (!secret) return null;
  try {
    const { payload } = await jwtVerify(token, secret);
    // Partner portal tokens share the secret when PARTNER_JWT_SECRET is unset: never staff.
    if (payload?.partnerId || payload?.partnerKey) return null;
    return normalizeRole(payload?.role);
  } catch {
    return null;
  }
}

export function resolveSwissPostFrankingLicenseForRole(role: StaffRole | null): string {
  const defaultLicense = String(process.env.SWISS_POST_FRANKING_LICENSE || "").trim();
  const adminLicense = String(process.env.SWISS_POST_FRANKING_LICENSE_ADMIN || "").trim();
  const logisticsLicense = String(
    process.env.SWISS_POST_FRANKING_LICENSE_LOGISTICS ||
      process.env.SWISS_POST_FRANKING_LICENSE_LOGISTIC ||
      ""
  ).trim();

  if (role === "logistics") return logisticsLicense || defaultLicense;
  if (role === "admin") return adminLicense || defaultLicense;
  return defaultLicense;
}
