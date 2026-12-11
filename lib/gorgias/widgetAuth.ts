import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";

/**
 * Who may read the Gorgias card: Gorgias itself (header "Authorization: Bearer <GORGIAS_WIDGET_TOKEN>", set in the
 * HTTP integration), or a staff session (the in-app preview). The token is compared in constant time and never logged.
 */
export type WidgetCaller = { kind: "gorgias" } | { kind: "staff"; role: string };

export function widgetToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const t = String(env.GORGIAS_WIDGET_TOKEN ?? "").trim();
  return t.length >= 16 ? t : null;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function widgetCaller(req: NextRequest, env: NodeJS.ProcessEnv = process.env): Promise<WidgetCaller | null> {
  const token = widgetToken(env);
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  if (token && bearer && safeEqual(bearer, token)) return { kind: "gorgias" };
  const role = await getOpsRoleFromRequest(req);
  return role ? { kind: "staff", role } : null;
}
