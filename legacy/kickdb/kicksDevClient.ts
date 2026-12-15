/**
 * LEGACY — direct KicksDB (api.kicks.dev v3) client. KicksDB closed sign-ups in
 * October 2026 and its SSE stream stopped serving us on 2026-11-28; pckt.sh (same
 * team) replaces it. Only used when STX_DATA_SOURCE != "pckt". Do not add callers:
 * go through galaxus/kickdb/client.ts, which dispatches on the data source.
 */
import {
  KICKDB_API_BASE_URL,
  KICKDB_API_KEY,
  KICKDB_API_KEY_HEADER,
  KICKDB_API_KEY_PREFIX,
} from "@/galaxus/config";
import type { KickDbProduct, KickDbSearchResponse, UnifiedGtinHit } from "@/galaxus/kickdb/client";

function buildHeaders(): HeadersInit {
  if (!KICKDB_API_KEY) {
    throw new Error("Missing KICKDB_API_KEY");
  }
  return {
    "Content-Type": "application/json",
    [KICKDB_API_KEY_HEADER]: `${KICKDB_API_KEY_PREFIX}${KICKDB_API_KEY}`,
  };
}

export async function legacySearchStockxProducts(
  query: string,
  opts?: { includeVariants?: boolean }
): Promise<KickDbSearchResponse> {
  const baseUrl = KICKDB_API_BASE_URL.replace(/\/$/, "");
  const url = new URL(`${baseUrl}/stockx/products`);
  url.searchParams.set("query", query);
  if (opts?.includeVariants) {
    url.searchParams.set("display[variants]", "true");
    url.searchParams.set("display[identifiers]", "true");
  }

  const response = await fetch(url.toString(), { headers: buildHeaders() });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`KickDB request failed (${response.status}): ${body}`);
  }
  return response.json() as Promise<KickDbSearchResponse>;
}

export async function legacyFetchStockxProductByIdOrSlugRaw(
  idOrSlug: string
): Promise<{ product: KickDbProduct; raw: unknown }> {
  const baseUrl = KICKDB_API_BASE_URL.replace(/\/$/, "");
  const url = new URL(`${baseUrl}/stockx/products/${idOrSlug}`);
  url.searchParams.set("currency", "CHF");
  url.searchParams.set("market", "CH");
  url.searchParams.set("display[variants]", "true");
  url.searchParams.set("display[traits]", "true");
  url.searchParams.set("display[identifiers]", "true");
  url.searchParams.set("display[prices]", "true");

  const response = await fetch(url.toString(), { headers: buildHeaders() });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`KickDB request failed (${response.status}): ${body}`);
  }
  const data = (await response.json()) as any;
  const product = (data?.product ?? data?.data ?? data) as KickDbProduct;
  return { product, raw: data };
}

export async function legacySearchUnifiedGtins(identifier: string): Promise<UnifiedGtinHit[]> {
  const baseUrl = KICKDB_API_BASE_URL.replace(/\/$/, "");
  const url = new URL(`${baseUrl}/unified/gtin`);
  url.searchParams.set("identifier", identifier);
  url.searchParams.set("source", "stockx");
  url.searchParams.set("limit", "20");
  const response = await fetch(url.toString(), { headers: buildHeaders() });
  if (response.status === 404) return [];
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`KickDB GTIN lookup failed (${response.status}): ${body.slice(0, 180)}`);
  }
  const data = (await response.json()) as { data?: UnifiedGtinHit[] };
  return Array.isArray(data?.data) ? data.data : [];
}
