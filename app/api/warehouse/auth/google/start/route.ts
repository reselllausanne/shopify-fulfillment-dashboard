import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { googleAuthUrl, googleClientFromEnv, safeWarehouseNext } from "@/lib/warehouseGoogleLogin";

const COOKIE = "wh_google_oauth";

export async function GET(req: NextRequest) {
  const next = safeWarehouseNext(req.nextUrl.searchParams.get("next"));
  const client = googleClientFromEnv();
  if (!client) return NextResponse.redirect(new URL("/warehouse/login?error=config", req.url));
  const state = randomBytes(24).toString("hex");
  const redirectUri = new URL("/api/warehouse/auth/google/callback", req.nextUrl.origin).toString();
  const res = NextResponse.redirect(googleAuthUrl({ clientId: client.clientId, redirectUri, state }));
  res.cookies.set(COOKIE, JSON.stringify({ state, next }), {
    httpOnly: true,
    sameSite: "lax",
    secure: req.nextUrl.protocol === "https:",
    path: "/api/warehouse/auth/google",
    maxAge: 600,
  });
  return res;
}
