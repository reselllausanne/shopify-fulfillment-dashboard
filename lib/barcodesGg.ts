/**
 * Barcodes.gg, the one place that knows how to ask it for the barcodes of a whole style.
 * https://barcodes.gg/guide/docs/api-instructions/ : `GET /api/v2/barcode/lookup/sku/{style}?sizerun=1`
 * answers one barcode per size (EU size label included) in a single call. A call that finds nothing is
 * HTTP 200 with `error: true` and is not billed. A publishable key (`pk_…`) only works with a site Origin.
 */

export type BarcodesGgSize = { eu: string; gtin: string; verified: boolean };

export type BarcodesGgStyleAnswer =
  | { ok: true; sizes: BarcodesGgSize[] }
  | { ok: false; reason: "not_found" | "no_key" | "quota" | "error"; detail?: string };

export function barcodesGgHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (!token.startsWith("pk_")) return headers;
  const origin = process.env.BARCODES_GG_ORIGIN?.trim() || "https://solution.resell-lausanne.ch";
  headers.Origin = origin;
  headers.Referer = origin.endsWith("/") ? origin : `${origin}/`;
  return headers;
}

/** Size labels compare equal whatever the spacing or the thirds glyph ("41 1/3", "41⅓", " 41  1/3 "). */
export function normalizeEuSize(raw: unknown): string {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/⅓/g, " 1/3")
    .replace(/⅔/g, " 2/3")
    .replace(/½/g, " 1/2")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(eu|size) ?/, "")
    .trim();
}

/** Pure reading of the API answer (kept apart so it is testable without the network). */
export function parseBarcodesGgSizerun(data: any): BarcodesGgStyleAnswer {
  if (!data || data.error === true) return { ok: false, reason: "not_found" };
  const list: any[] = Array.isArray(data.barcodes) ? data.barcodes : [];
  const sizes: BarcodesGgSize[] = [];
  for (const b of list) {
    const gtin = String(b?.product_barcode_value ?? "").trim();
    const eu = normalizeEuSize(b?.product_size?.eu);
    if (!gtin || !eu) continue;
    sizes.push({ eu, gtin, verified: b?.isVerified === true });
  }
  return sizes.length > 0 ? { ok: true, sizes } : { ok: false, reason: "not_found" };
}

export async function lookupBarcodesByStyle(
  styleCode: string,
  options: { fetchImpl?: typeof fetch; token?: string; timeoutMs?: number } = {}
): Promise<BarcodesGgStyleAnswer> {
  const token = (options.token ?? process.env.BARCODES_GG_API_KEY ?? "").trim();
  if (!token) return { ok: false, reason: "no_key" };
  const style = String(styleCode ?? "").trim();
  if (style.length < 3) return { ok: false, reason: "not_found" };
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`https://barcodes.gg/api/v2/barcode/lookup/sku/${encodeURIComponent(style)}?sizerun=1`, {
      headers: barcodesGgHeaders(token),
      signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
    });
    if (res.status === 400 || res.status === 404) return { ok: false, reason: "not_found" };
    if (res.status === 403 || res.status === 429) return { ok: false, reason: "quota", detail: `HTTP ${res.status}` };
    if (!res.ok) return { ok: false, reason: "error", detail: `HTTP ${res.status}` };
    return parseBarcodesGgSizerun(await res.json());
  } catch (err) {
    return { ok: false, reason: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}
