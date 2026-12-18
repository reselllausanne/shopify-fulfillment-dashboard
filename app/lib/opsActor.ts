import { jwtVerify } from "jose";
import type { NextRequest } from "next/server";
import { openAccessRole } from "./openAccess";

export type OpsRole = "admin" | "logistics" | "sav";

/** The role carried by a staff `auth_token` (or the open-access role of a warehouse Mac); null when absent or invalid. */
export async function getOpsRoleFromToken(token: string | undefined): Promise<OpsRole | null> {
  const open = openAccessRole();
  if (open) return open;
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!token || !secret) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret));
    // Partner portal tokens share the secret when PARTNER_JWT_SECRET is unset: never staff.
    if (payload?.partnerId || payload?.partnerKey) return null;
    const role = payload?.role;
    return role === "admin" || role === "logistics" || role === "sav" ? role : null;
  } catch {
    return null;
  }
}

export async function getOpsRoleFromRequest(req: NextRequest): Promise<OpsRole | null> {
  return getOpsRoleFromToken(req.cookies.get("auth_token")?.value);
}
