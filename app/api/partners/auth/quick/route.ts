import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { createPartnerToken, partnerAuthCookieName } from "@/app/lib/partnerAuth";
import {
  accessCodeMatches,
  clearQuickLoginFailures,
  clientIp,
  normalizeKey,
  pickCanonicalPartner,
  quickLoginRetryAfter,
  recordQuickLoginFailure,
  resolveAccessCode,
  throttleKey,
} from "@/app/lib/partnerQuickLogin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** One message for every refusal (no code configured, wrong code, unknown or disabled partner): nothing to enumerate. */
const INVALID = { ok: false, error: "Invalid credentials" } as const;

/**
 * Quick sign-in: partner key + access code. The code is mandatory (see lib/partnerQuickLogin): without a
 * configured code the partner cannot sign in here. This route never creates, renames or re-enables a partner.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const partnerKey = String(body?.partnerKey ?? "").trim();
    const accessCode = body?.accessCode != null ? String(body.accessCode).trim() : "";

    if (!partnerKey) {
      return NextResponse.json({ ok: false, error: "partnerKey is required" }, { status: 400 });
    }
    if (!/^[a-z0-9_-]{2,20}$/i.test(partnerKey)) {
      return NextResponse.json({ ok: false, error: "partnerKey format is invalid" }, { status: 400 });
    }

    const limitKey = throttleKey(clientIp(request.headers), partnerKey);
    const retryAfter = quickLoginRetryAfter(limitKey);
    if (retryAfter > 0) {
      return NextResponse.json(
        { ok: false, error: "Too many attempts. Try again later." },
        { status: 429, headers: { "Retry-After": String(retryAfter) } }
      );
    }

    const expected = resolveAccessCode(partnerKey);
    if (!expected) {
      console.warn("[PARTNER][QUICK] refused: no access code configured", {
        accessEnvKey: `PARTNER_ACCESS_${normalizeKey(partnerKey)}`,
      });
      recordQuickLoginFailure(limitKey);
      return NextResponse.json(INVALID, { status: 401 });
    }
    if (!accessCode || !accessCodeMatches(expected, accessCode)) {
      recordQuickLoginFailure(limitKey);
      return NextResponse.json(INVALID, { status: 401 });
    }

    const prismaAny = prisma as any;
    if (!prismaAny.partner) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Partner model not available. Restart the server after Prisma generate/db push.",
        },
        { status: 500 }
      );
    }

    // Case-insensitive match, ONE row: exactly the typed key first (as before), else the upper-case key.
    // Read-only: no create, no update.
    const rows: { id: string; key: string; active: boolean }[] = await prismaAny.partner.findMany({
      where: { key: { equals: partnerKey, mode: "insensitive" } },
      select: { id: true, key: true, active: true },
    });
    const partner = pickCanonicalPartner(rows, partnerKey);
    // A partner disabled under any spelling of its key stays disabled: no way around it via a duplicate row.
    if (!partner || rows.some((r) => !r.active)) {
      recordQuickLoginFailure(limitKey);
      return NextResponse.json(INVALID, { status: 401 });
    }

    clearQuickLoginFailures(limitKey);
    const token = await createPartnerToken({
      partnerId: partner.id,
      partnerKey: partner.key,
      role: "partner",
    });

    const response = NextResponse.json({
      ok: true,
      partnerId: partner.id,
      partnerKey: partner.key,
      redirect: "/partners/dashboard",
    });
    response.cookies.set(partnerAuthCookieName, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
    return response;
  } catch (error: unknown) {
    console.error("[PARTNER][AUTH][QUICK] Failed:", error);
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: string }).code)
        : "";
    if (code === "PARTNER_SIGNING_NOT_CONFIGURED") {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Server setup is incomplete. Ask your administrator to add the same secret used for the main staff login page (environment), then restart the app.",
        },
        { status: 500 }
      );
    }
    return NextResponse.json({ ok: false, error: "Sign-in failed" }, { status: 500 });
  }
}
