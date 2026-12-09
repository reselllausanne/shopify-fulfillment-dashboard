import { NextRequest, NextResponse } from "next/server";
import { openAccessRole } from "@/app/lib/openAccess";
import { jwtVerify } from "jose";

function decodeCallbackPath(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isPartnerPortalPath(pathname: string) {
  return pathname === "/partners" || pathname.startsWith("/partners/");
}

function isPartnerApiPath(pathname: string) {
  return pathname.startsWith("/api/partners/");
}

function isPartnerDecathlonApiRequest(pathname: string, searchParams: URLSearchParams) {
  if (!pathname.startsWith("/api/decathlon/")) return false;
  return String(searchParams.get("scope") ?? "").trim().toLowerCase() === "partner";
}

function isDecathlonOpsCronRequest(req: NextRequest) {
  if (req.nextUrl.pathname !== "/api/decathlon/ops/run") return false;
  const expected = String(process.env.DECATHLON_OPS_CRON_TOKEN ?? "").trim();
  const supplied = String(req.headers.get("x-decathlon-ops-token") ?? "").trim();
  return expected.length > 0 && supplied === expected;
}

function isShopifyInstallRequest(pathname: string, searchParams: URLSearchParams): boolean {
  if (pathname !== "/") return false;
  const shop = String(searchParams.get("shop") ?? "").trim();
  if (!shop) return false;
  return searchParams.has("hmac") || searchParams.has("host") || searchParams.has("timestamp");
}

// Paths that don't require authentication
const PUBLIC_PATHS = [
  "/login",
  "/returns",
  "/auth",
  "/api/auth",
  "/api/auth/login",
  "/api/shopify/returns/request",
  "/api/shopify/returns/returnable",
  "/api/shopify/returns/label",
  // Shopify order webhooks — HMAC-verified (SHOPIFY_API_SECRET).
  "/api/shopify/webhooks",
  "/api/galaxus",
  "/api/galaxus/ops",
  "/api/galaxus/feeds",
  "/api/galaxus/export",
  // Internal machine-to-machine buffer routes (SSE listener/consumer/bootstrap).
  // Own shared-secret gate via KICKDB_INTERNAL_TOKEN (app/api/kickdb/auth.ts).
  "/api/kickdb",
  // Health provider webhooks (Garmin/WHOOP). Verified via HEALTH_WEBHOOK_SECRET.
  "/api/health/integrations/webhook",
  // Shopify per-location inventory mirror (cron). Same shared-secret gate.
  "/api/inventory/locations",
  // Phase 2 resolver dry-run diff. Same shared-secret gate.
  "/api/inventory/physical-diff",
  // Phase 4 convergence trigger (15-min cron). Same shared-secret gate.
  "/api/inventory/convergence",
  // Decathlon Mirakl order poll (10-min cron). Same shared-secret gate.
  "/api/decathlon/orders/poll",
  // StockX AWB/status cron. Route itself only accepts localhost Host or admin cookie.
  "/api/admin/stockx-awb-sync",
  // Consolidated StockX daily recap. Same localhost/admin gate.
  "/api/admin/stockx-daily-recap",
  // Shopify Express daily buy cron. Same localhost/admin gate.
  "/api/admin/stockx-checkout",
  // Phase 4 orphan reconciliation (physical stock without STX row).
  "/api/inventory/reconcile-orphans",
  "/api/tracking/token",
  // Shopify custom pixel funnel ingest. Own gate: FUNNEL_TRACK_KEY + origin allowlist + rate limit.
  "/api/track/funnel",
  // BFCM landing size click. Own gate: origin allowlist + rate limit + Klaviyo hold/consent checks.
  "/api/bfcm/confirm",
  // QZ Tray public cert only (never private key). Needed for silent print + override.crt download.
  "/api/qz/certificate",
  "/api/qz/override.crt",
  "/_next",
  "/static",
  "/favicon.ico",
  "/logo.png",
  "/track", // Public tracking links for customers
];

// Paths that the logistics team CAN access
const LOGISTICS_ALLOWED_PATHS = [
  "/scan",
  "/restock",
  "/api/restock",
  "/decathlon/returns",
  "/api/decathlon/returns/receipt",
  "/api/scan-awb",
  "/api/fulfill-from-awb",
  "/api/logistics/fulfillment-stats",
  "/api/swiss-post/label-from-awb",
  "/api/shopify/order-by-name", // Used by scanner search
  "/api/shopify/returns/requested",
  "/api/shopify/returns/accept",
  "/api/notifications/goat-tracking",
];

export async function proxy(req: NextRequest) {
  const { pathname, searchParams } = req.nextUrl;
  const isApiPath = pathname.startsWith("/api/");
  const token = req.cookies.get("auth_token")?.value;

  // Staff login URL with partner callback → partner login (no auth_token needed)
  if (pathname === "/login" || pathname === "/login/") {
    const cb = decodeCallbackPath(searchParams.get("callbackUrl"));
    if (cb && cb.startsWith("/") && !cb.startsWith("//") && cb.startsWith("/partners")) {
      const dest = new URL("/partners/login", req.url);
      if (cb !== "/partners/login") {
        dest.searchParams.set("callbackUrl", cb);
      }
      return NextResponse.redirect(dest, 302);
    }
  }

  // Local Mac of the warehouse: no password at all (see app/lib/openAccess.ts, local database only).
  if (openAccessRole()) {
    return NextResponse.next();
  }

  // Shopify install often lands on "/" first (App URL). Bounce unauthenticated traffic to /auth.
  if (!token && isShopifyInstallRequest(pathname, searchParams)) {
    const authUrl = new URL("/auth", req.url);
    const shop = String(searchParams.get("shop") ?? "").trim();
    if (shop) {
      authUrl.searchParams.set("shop", shop);
    }
    return NextResponse.redirect(authUrl, 302);
  }

  // 1. Allow public paths (includes full partner portal + partner APIs)
  if (
    isPartnerPortalPath(pathname) ||
    isPartnerApiPath(pathname) ||
    isPartnerDecathlonApiRequest(pathname, searchParams) ||
    isDecathlonOpsCronRequest(req) ||
    PUBLIC_PATHS.some((path) => pathname.startsWith(path))
  ) {
    return NextResponse.next();
  }

  if (!token) {
    if (isApiPath) {
      return NextResponse.json(
        {
          ok: false,
          error: "Unauthorized",
          details: "Missing auth_token cookie. Login required.",
        },
        { status: 401 }
      );
    }
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(loginUrl);
  }

  try {
    // 3. Verify JWT
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      console.error("[PROXY] Missing JWT_SECRET");
      return NextResponse.next(); // Fail open in case of config error to prevent lockout
    }

    const secret = new TextEncoder().encode(jwtSecret);
    const { payload } = await jwtVerify(token, secret);
    const role = payload.role as string;

    // 4. Role-Based Access Control
    
    // If Admin, allow everything
    if (role === "admin") {
      return NextResponse.next();
    }

    // Logistics is staff (not partner) → allow normal staff routes,
    // except personal health data (admin-only).
    if (role === "logistics") {
      if (pathname.startsWith("/health") || pathname.startsWith("/api/health/")) {
        if (pathname.startsWith("/api/health/integrations/webhook")) {
          return NextResponse.next();
        }
        if (pathname.startsWith("/api/")) {
          return NextResponse.json(
            { ok: false, error: "Forbidden", details: "Health module is admin-only." },
            { status: 403 }
          );
        }
        return NextResponse.redirect(new URL("/", req.url));
      }
      return NextResponse.next();
    }

    // SAV: the SAV agent page, the ops console, and their APIs.
    if (role === "sav") {
      if (
        pathname === "/sav" ||
        pathname.startsWith("/sav/") ||
        pathname.startsWith("/api/sav/") ||
        pathname === "/ops" ||
        pathname.startsWith("/ops/") ||
        pathname === "/api/ops/me" ||
        pathname === "/api/ops/returns" ||
        pathname.startsWith("/api/ops/returns/")
      ) {
        return NextResponse.next();
      }
      if (isApiPath) {
        return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
      }
      return NextResponse.redirect(new URL("/sav", req.url));
    }

    if (isApiPath) {
      return NextResponse.json(
        { ok: false, error: "Forbidden", details: "Unknown or unauthorized role." },
        { status: 403 }
      );
    }

    // Unknown role - redirect to login
    return NextResponse.redirect(new URL("/login", req.url));
  } catch (error) {
    console.error("[PROXY] Auth error:", error);
    if (isApiPath) {
      return NextResponse.json(
        { ok: false, error: "Unauthorized", details: "Invalid or expired auth_token." },
        { status: 401 }
      );
    }
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(loginUrl);
  }
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api/auth/login (handled in PUBLIC_PATHS)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
