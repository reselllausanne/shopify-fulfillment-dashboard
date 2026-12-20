import { NextResponse } from "next/server";
import {
  getReturnableItemsForOrder,
  ShopifyReturnRequestError,
} from "@/shopify/returns/createAndOpenReturn";
import { toPublicReturnsErrorMessage } from "@/shopify/returns/publicApiErrors";
import {
  browseShopCatalog,
  fetchShopProductVariants,
  searchShopCatalog,
} from "@/shopify/returns/shopCatalogSearch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://resell-lausanne.ch",
  "https://www.resell-lausanne.ch",
];
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 80;

const globalForRateLimit = globalThis as typeof globalThis & {
  __shopifyCatalogSearchRateLimit?: Map<string, number[]>;
};
if (!globalForRateLimit.__shopifyCatalogSearchRateLimit) {
  globalForRateLimit.__shopifyCatalogSearchRateLimit = new Map<string, number[]>();
}
const rateLimitStore = globalForRateLimit.__shopifyCatalogSearchRateLimit;

function resolveAllowedOrigins(): string[] {
  const raw = String(process.env.RETURNS_CORS_ORIGINS ?? "").trim();
  if (!raw) return DEFAULT_ALLOWED_ORIGINS;
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function getRequestIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const recent = (rateLimitStore.get(ip) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimitStore.set(ip, recent);
    return true;
  }
  recent.push(now);
  rateLimitStore.set(ip, recent);
  return false;
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Returns-Key",
    Vary: "Origin",
  };
  if (!origin) return headers;
  if (resolveAllowedOrigins().includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function ensureOriginAllowed(origin: string | null) {
  if (!origin) return;
  if (!resolveAllowedOrigins().includes(origin)) {
    throw new ShopifyReturnRequestError("FORBIDDEN_ORIGIN", "Origin is not allowed", 403);
  }
}

function ensurePublicApiKey(request: Request) {
  const required = String(process.env.RETURNS_PUBLIC_API_KEY ?? "").trim();
  if (!required) return;
  const provided = String(request.headers.get("x-returns-key") ?? "").trim();
  if (!provided || provided !== required) {
    throw new ShopifyReturnRequestError("UNAUTHORIZED", "Missing or invalid returns API key", 401);
  }
}

export async function OPTIONS(request: Request) {
  const origin = request.headers.get("origin");
  const headers = buildCorsHeaders(origin);
  try {
    ensureOriginAllowed(origin);
  } catch {
    return new NextResponse(null, { status: 403, headers });
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  const headers = buildCorsHeaders(origin);
  const ip = getRequestIp(request);

  try {
    ensureOriginAllowed(origin);
    ensurePublicApiKey(request);
    if (isRateLimited(ip)) {
      return NextResponse.json(
        { success: false, error: "RATE_LIMITED", message: "Too many requests, try again later." },
        { status: 429, headers }
      );
    }

    const body = await request.json().catch(() => ({}));
    // Same gate as the rest of the portal: only a customer who can open his order may search.
    await getReturnableItemsForOrder({ orderNumber: body?.orderNumber, email: body?.email });

    // One card opened → its sizes. A query → the storefront autocomplete. Nothing typed → the available catalogue.
    const handle = String(body?.handle ?? "").trim();
    if (handle) {
      const variants = await fetchShopProductVariants(handle);
      return NextResponse.json({ success: true, variants }, { status: 200, headers });
    }
    const q = String(body?.q ?? "").trim();
    const products = q.length >= 1 ? await searchShopCatalog(q, 24) : await browseShopCatalog(24);
    return NextResponse.json({ success: true, products }, { status: 200, headers });
  } catch (error: unknown) {
    if (error instanceof ShopifyReturnRequestError) {
      return NextResponse.json(
        {
          success: false,
          error: error.code,
          message: toPublicReturnsErrorMessage(error),
          details: error.details ?? null,
        },
        { status: error.status, headers }
      );
    }
    console.error("[SHOPIFY][RETURNS][CATALOG-SEARCH] Unhandled error", error);
    return NextResponse.json(
      {
        success: false,
        error: "SERVER_ERROR",
        message: error instanceof Error ? error.message : "Unexpected server error",
      },
      { status: 500, headers }
    );
  }
}
