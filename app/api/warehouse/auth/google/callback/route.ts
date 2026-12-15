import { NextRequest, NextResponse } from "next/server";
import { signOperatorToken } from "@/lib/warehouse/api/http";
import { getWarehouseDb } from "@/lib/warehouse/db";
import { WarehouseError } from "@/lib/warehouse/errors";
import { operatorFromGoogle } from "@/lib/warehouse/operators";
import { googleClientFromEnv, googleProfileFromCode, publicOrigin, safeWarehouseNext } from "@/lib/warehouseGoogleLogin";

const COOKIE = "wh_google_oauth";
const STORAGE_KEY = "warehouse.operator.v1";

function doneHtml(operator: { operatorId: string; name: string; token: string }, next: string): string {
  const stored = JSON.stringify(operator);
  return `<!doctype html><meta charset="utf-8"><title>Connexion</title><script>
localStorage.setItem(${JSON.stringify(STORAGE_KEY)}, ${JSON.stringify(stored)});
location.replace(${JSON.stringify(next)});
</script>`;
}

export async function GET(req: NextRequest) {
  const origin = publicOrigin({
    origin: req.nextUrl.origin,
    forwardedHost: req.headers.get("x-forwarded-host"),
    forwardedProto: req.headers.get("x-forwarded-proto"),
  });
  const fail = (code: string) => {
    const res = NextResponse.redirect(new URL(`/warehouse/login?error=${code}`, origin));
    res.cookies.set(COOKIE, "", { path: "/api/warehouse/auth/google", maxAge: 0 });
    return res;
  };
  if (req.nextUrl.searchParams.get("error")) return fail("google");
  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  let saved: { state?: string; next?: string } = {};
  try {
    saved = JSON.parse(req.cookies.get(COOKIE)?.value ?? "") as { state?: string; next?: string };
  } catch {
    saved = {};
  }
  const next = safeWarehouseNext(saved.next);
  if (!code || !state || state !== saved.state) return fail("state");
  const client = googleClientFromEnv();
  if (!client) return fail("config");
  const redirectUri = new URL("/api/warehouse/auth/google/callback", origin).toString();
  try {
    const profile = await googleProfileFromCode({ client, code, redirectUri });
    const db = await getWarehouseDb();
    const op = await operatorFromGoogle(db, profile);
    const token = await signOperatorToken({ id: op.id, name: op.name });
    const res = new NextResponse(doneHtml({ operatorId: op.id, name: op.name, token }, next), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
    res.cookies.set(COOKIE, "", { path: "/api/warehouse/auth/google", maxAge: 0 });
    return res;
  } catch (err) {
    console.error("[warehouse] google login failed", err instanceof WarehouseError ? err.code : err instanceof Error ? err.message : "error");
    return fail(err instanceof WarehouseError && err.status === 403 ? "denied" : "google");
  }
}
