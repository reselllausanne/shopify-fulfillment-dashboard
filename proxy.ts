import { NextRequest, NextResponse } from "next/server";
import { openAccessRole } from "@/app/lib/openAccess";
import { jwtVerify } from "jose";
import { getPartnerSessionClaims } from "@/app/lib/partnerJwt";
import { isHostLocalRequest } from "@/lib/hostLocalRequest";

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
  "/api/shopify/returns/replacement-options",
  "/api/shopify/returns/catalog-search",
  "/api/shopify/returns/exchange-preview",
  "/api/shopify/returns/label",
  // Shopify order webhooks — HMAC-verified (SHOPIFY_API_SECRET).
  "/api/shopify/webhooks",
  // Health provider webhooks (Garmin/WHOOP). Verified via HEALTH_WEBHOOK_SECRET.
  "/api/health/integrations/webhook",
  // The card beside a Gorgias ticket: gated by GORGIAS_WIDGET_TOKEN in the route (lib/gorgias/widgetAuth.ts).
  "/api/gorgias/widget",
  "/api/tracking/token",
  // Shopify custom pixel funnel ingest. Own gate: FUNNEL_TRACK_KEY + origin allowlist + rate limit.
  "/api/track/funnel",
  // BFCM landing size click. Own gate: origin allowlist + rate limit + Klaviyo hold/consent checks.
  "/api/bfcm/confirm",
  // QZ Tray public cert only (never private key). Needed for silent print + override.crt download.
  "/api/qz/certificate",
  "/api/qz/override.crt",
  // Order page of a partner shop. Own gate: secret link key PRO_ORDER_KEY (lib/pro/portal.ts).
  "/pro",
  "/api/pro",
  // Product pictures converted to JPEG for Galaxus (digits-only address, tradeinn only).
  "/api/feed-image",
  "/_next",
  "/static",
  "/favicon.ico",
  "/logo.png",
  "/track", // Public tracking links for customers
];

/**
 * Machine routes called by VPS crons / workers on http://127.0.0.1:3000 (no login).
 * Until 2026-12-10 they were in PUBLIC_PATHS, so anyone on the internet could call them
 * (e.g. /api/galaxus/orders listed customer orders, /api/galaxus/supplier/clear wiped rows).
 * Now: host-local requests pass (see lib/hostLocalRequest.ts), internet traffic needs a
 * staff session like any other route (the admin UI calls /api/galaxus/* with its cookie).
 */
const HOST_LOCAL_MACHINE_PATHS = [
  "/api/galaxus",
  "/api/kickdb",
  "/api/inventory/locations",
  "/api/inventory/physical-diff",
  "/api/inventory/convergence",
  "/api/inventory/reconcile-orphans",
  "/api/decathlon/orders/poll",
  "/api/admin/stockx-awb-sync",
  "/api/admin/stockx-daily-recap",
  "/api/admin/stockx-checkout",
];

/** Segment-aware prefix match: "/api/shopify/returns/request" must not match ".../requested". */
function matchesPathPrefix(pathname: string, prefix: string): boolean {
  if (pathname === prefix) return true;
  return pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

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
    isDecathlonOpsCronRequest(req) ||
    PUBLIC_PATHS.some((path) => matchesPathPrefix(pathname, path))
  ) {
    return NextResponse.next();
  }

  // Decathlon partner scope: only with a valid partner session (the query flag alone opened
  // every /api/decathlon/* route, including ops/run and label PDFs).
  if (isPartnerDecathlonApiRequest(pathname, searchParams)) {
    if (await getPartnerSessionClaims(req)) return NextResponse.next();
    if (!token) {
      return NextResponse.json(
        { ok: false, error: "Unauthorized", details: "Partner login required." },
        { status: 401 }
      );
    }
    // Staff with a cookie: fall through to the normal staff checks below.
  }

  if (
    HOST_LOCAL_MACHINE_PATHS.some((path) => matchesPathPrefix(pathname, path)) &&
    isHostLocalRequest(req.headers)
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
    // Partner portal tokens are signed with the same secret when PARTNER_JWT_SECRET is unset
    // and can carry role "admin": never accept one as a staff session.
    if (payload.partnerId || payload.partnerKey) {
      throw new Error("partner token used as staff auth_token");
    }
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

    // SAV: its pages, the returns and rules of the ops console, and their APIs (docs/sav/CADRE-SAV.md, 2026-12-15).
    if (role === "sav") {
      if (
        pathname === "/sav" ||
        pathname.startsWith("/sav/") ||
        pathname.startsWith("/api/sav/") ||
        pathname === "/ops/retours" ||
        pathname.startsWith("/ops/retours/") ||
        pathname === "/ops/regles" ||
        pathname === "/api/ops/me" ||
        pathname === "/api/ops/returns" ||
        pathname.startsWith("/api/ops/returns/")
      ) {
        return NextResponse.next();
      }
      if (isApiPath) {
        return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
      }
      return NextResponse.redirect(new URL("/sav/commande", req.url));
    }

    // Vinted monitor guest (VINTED_PASSWORD): that page and its API, nothing else of the dashboard.
    if (role === "vinted") {
      if (pathname === "/vinted" || pathname.startsWith("/vinted/") || pathname.startsWith("/api/vinted/")) {
        return NextResponse.next();
      }
      if (isApiPath) {
        return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
      }
      return NextResponse.redirect(new URL("/vinted", req.url));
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
