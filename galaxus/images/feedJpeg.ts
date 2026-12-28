/**
 * Galaxus downloads JPEG and PNG only. About 1.09 M rows of the product file carried a WebP address and were
 * refused with "Image download error" (2026-12-25: 53,958 of 54,002 refusals were WebP).
 *
 * Two cases, applied while the CSV is written so the million snapshot rows are not rewritten in the database:
 * - shops that publish the same picture as .jpg next to the .webp (checked 2026-12-26, ftshp 2026-12-28): only the extension changes;
 * - tradeinn, which answers WebP whatever the address says: our public route converts the picture on the fly.
 */
const JPG_TWIN_HOSTS = /^(?:images-\d\.cdn\.hhv\.de|www\.gigasport\.ch|www\.kastner-oehler\.ch|titoloshop\.com|static\.ftshp\.digital)$/;
const TRADEINN = /^https:\/\/www\.tradeinn\.com\/f\/(\d{1,10})\/(\d{1,12})\/(\d{1,12}(?:_\d{1,3})?)\.webp$/i;

export const FEED_IMAGE_COLUMNS = ["MainImageUrl", "ImageUrl_1", "ImageUrl_2"] as const;

export function feedImageBaseUrl(): string {
  const raw = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  return raw.startsWith("https://") ? raw : "https://solution.resell-lausanne.ch";
}

export function toGalaxusJpegUrl(url: string, baseUrl: string = feedImageBaseUrl()): string {
  if (!/\.webp(?:$|\?)/i.test(url)) return url;
  const t = TRADEINN.exec(url);
  if (t) return `${baseUrl}/api/feed-image/tradeinn/${t[1]}/${t[2]}/${t[3]}.jpg`;
  try {
    const u = new URL(url);
    if (!JPG_TWIN_HOSTS.test(u.hostname.toLowerCase())) return url;
  } catch {
    return url;
  }
  return url.replace(/\.webp(?=$|\?)/i, ".jpg");
}

/** One product row of the CSV, image columns in a format Galaxus accepts. Same object back when nothing changes. */
export function withJpegImages<T extends Record<string, unknown>>(row: T, baseUrl: string = feedImageBaseUrl()): T {
  let out: Record<string, unknown> | null = null;
  for (const column of FEED_IMAGE_COLUMNS) {
    const value = row[column];
    if (typeof value !== "string" || !value) continue;
    const next = toGalaxusJpegUrl(value, baseUrl);
    if (next !== value) (out ??= { ...row })[column] = next;
  }
  return (out as T | null) ?? row;
}

/** The tradeinn address behind a request to our route, or null: digits only, so no other address can be fetched. */
export function tradeinnSourceUrl(group: string, product: string, file: string): string | null {
  const m = /^(\d{1,12}(?:_\d{1,3})?)\.jpg$/.exec(file);
  if (!m || !/^\d{1,10}$/.test(group) || !/^\d{1,12}$/.test(product)) return null;
  return `https://www.tradeinn.com/f/${group}/${product}/${m[1]}.webp`;
}
