import { jwtVerify } from "jose";
import type { NextRequest } from "next/server";
import { openAccessRole } from "./openAccess";

export type OpsRole = "admin" | "logistics" | "sav";

export async function getOpsRoleFromRequest(req: NextRequest): Promise<OpsRole | null> {
  const open = openAccessRole();
  if (open) return open;
  const token = req.cookies.get("auth_token")?.value;
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!token || !secret) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret));
    const role = payload?.role;
    return role === "admin" || role === "logistics" || role === "sav" ? role : null;
  } catch {
    return null;
  }
}
