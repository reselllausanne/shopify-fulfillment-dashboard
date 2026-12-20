import { pcktClient } from "@/pckt/client";

/**
 * Fallback hero photo from GOAT (pckt cached catalog) when StockX only has its
 * grey placeholder. Matches on the exact style code; returns null otherwise.
 */
export function normalizeStyleCode(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s/]+/g, "-")
    .trim();
}

export function styleCodeFromRaw(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const sku = normalizeStyleCode(row.sku ?? row.style_id ?? row.styleId);
  return sku || null;
}

type GoatSearchRow = { id?: number | string; slug?: string | null; sku?: string | null };

export function pickExactGoatHit(rows: GoatSearchRow[], sku: string): GoatSearchRow | null {
  const want = normalizeStyleCode(sku);
  if (!want) return null;
  return rows.find((r) => normalizeStyleCode(r.sku) === want) ?? null;
}

export async function goatHeroCandidates(raw: unknown): Promise<{ sku: string; urls: string[] } | null> {
  const sku = styleCodeFromRaw(raw);
  if (!sku) return null;
  const client = pcktClient();
  const res = await client.get<GoatSearchRow[] | { items?: GoatSearchRow[] }>("/v1/catalog/goat/search", {
    query: sku,
    market: "US",
  });
  const rows: GoatSearchRow[] = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
  const hit = pickExactGoatHit(rows, sku);
  if (!hit || (hit.id == null && !hit.slug)) return null;
  const product = await client.get<{ images?: unknown }>("/v1/catalog/goat/product", {
    id: String(hit.id ?? hit.slug),
    market: "US",
  });
  const urls = (Array.isArray(product?.images) ? product.images : [])
    .map((u) => String(u ?? "").trim())
    .filter((u) => /^https:\/\//.test(u));
  return urls.length ? { sku, urls } : null;
}
