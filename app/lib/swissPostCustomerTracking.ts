/**
 * Canonical storage form for a Shopify order id: always the full GID.
 * `ShopifyOrder.shopifyOrderId` holds GIDs, so every table that joins against it
 * must store the same shape or the join silently returns nothing.
 */
export function toShopifyOrderGid(raw: string | number | null | undefined): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.startsWith("gid://")) return value;
  const numeric = value.replace(/\D/g, "");
  return numeric ? `gid://shopify/Order/${numeric}` : value;
}

export function shopifyOrderIdAliases(raw: string | number | null | undefined): string[] {
  const value = String(raw ?? "").trim();
  if (!value) return [];
  const numeric = value.replace(/^gid:\/\/shopify\/Order\//i, "").trim();
  const gid = numeric ? `gid://shopify/Order/${numeric}` : "";
  const out: string[] = [];
  for (const candidate of [value, numeric, gid]) {
    if (candidate && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}

/**
 * Public Swiss Post tracking link, as documented on post.ch ("Sendungsinformationen für Ihre Kunden"):
 * `www.post.ch/swisspost-tracking?formattedParcelCodes=<code>` (dotted or compact code). It redirects to
 * the "My consignments" search on mys.post.ch, shown in the browser's language.
 * Keep `www.post.ch` without a language prefix: `www.swisspost.ch/...` and `www.post.ch/fr/...` answer 404
 * (checked 2026-12-10).
 */
const SWISS_POST_TRACKING_LINK = "https://www.post.ch/swisspost-tracking";

export function buildSwissPostTrackingUrl(trackingNumber: string): string {
  const code = trackingNumber.replace(/\s+/g, "");
  return `${SWISS_POST_TRACKING_LINK}?formattedParcelCodes=${encodeURIComponent(code)}`;
}

/**
 * The old Swiss Post search page (`service.post.ch/ekp-web/...`) is gone: every link to it answers 404.
 * Fulfillments and emails made before the switch still carry it.
 */
export function isRetiredSwissPostTrackingUrl(raw: string | null | undefined): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === "service.post.ch" && url.pathname.toLowerCase().startsWith("/ekp-web/");
  } catch {
    return false;
  }
}

/** The parcel code inside an old `service.post.ch/ekp-web/ui/entry/search/<code>` link. */
function codeFromRetiredSwissPostUrl(raw: string): string {
  if (!isRetiredSwissPostTrackingUrl(raw)) return "";
  const match = new URL(raw.trim()).pathname.match(/\/entry\/search\/([^/]+)/i);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return "";
  }
}

/**
 * The link to give a customer for a stored Swiss Post link: an old (dead) link is rebuilt in the
 * current form from the parcel number, or from the code the old link carries. Other links pass through.
 */
export function refreshSwissPostTrackingUrl(
  trackingUrl: string | null | undefined,
  trackingNumber?: string | null
): string | null {
  const url = String(trackingUrl ?? "").trim();
  if (!url) return null;
  if (!isRetiredSwissPostTrackingUrl(url)) return url;
  const code = String(trackingNumber ?? "").trim() || codeFromRetiredSwissPostUrl(url);
  return code ? buildSwissPostTrackingUrl(code) : url;
}

export function isSwissPostTrackingUrl(raw: string | null | undefined): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host.includes("post.ch") || host.includes("swisspost");
  } catch {
    return false;
  }
}

export function looksLikeSwissPostIdent(raw: string | null | undefined): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  if (/^99\.\d{2}\.\d{6,}$/.test(value)) return true;
  const compact = value.replace(/[\s.]/g, "");
  if (/^99\d{16}$/.test(compact)) return true;
  if (/^\d{18}$/.test(compact) && compact.startsWith("99")) return true;
  return false;
}

function looksLikeForeignCarrierTracking(raw: string): boolean {
  const value = raw.trim().toUpperCase();
  if (value.startsWith("1Z")) return true;
  if (/^GB\d+/i.test(value)) return true;
  if (value.startsWith("DHL")) return true;
  return false;
}

export function isSwissPostOutbound(opts: {
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  trackingCompany?: string | null;
}): boolean {
  const trackingNumber = String(opts.trackingNumber ?? "").trim();
  if (trackingNumber && looksLikeForeignCarrierTracking(trackingNumber)) return false;
  if (isSwissPostTrackingUrl(opts.trackingUrl)) return true;
  if (looksLikeSwissPostIdent(trackingNumber)) return true;
  const company = String(opts.trackingCompany ?? "").toLowerCase();
  const companyLooksSwiss = company.includes("post") || company.includes("poste") || company.includes("swiss");
  const compact = trackingNumber.replace(/[\s.]/g, "");
  if (companyLooksSwiss && /^\d{12,}$/.test(compact)) return true;
  return false;
}

export function resolveSwissPostCustomerTracking(opts: {
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  trackingCompany?: string | null;
}): { trackingNumber: string; trackingUrl: string } | null {
  const trackingNumber = String(opts.trackingNumber ?? "").trim();
  const trackingUrlRaw = String(opts.trackingUrl ?? "").trim();
  if (!trackingNumber && !trackingUrlRaw) return null;
  if (!isSwissPostOutbound(opts)) return null;

  const trackingUrl = isSwissPostTrackingUrl(trackingUrlRaw)
    ? (refreshSwissPostTrackingUrl(trackingUrlRaw, trackingNumber) ?? trackingUrlRaw)
    : trackingNumber
      ? buildSwissPostTrackingUrl(trackingNumber)
      : trackingUrlRaw;
  if (!trackingUrl) return null;
  return {
    trackingNumber: trackingNumber || codeFromRetiredSwissPostUrl(trackingUrlRaw) || trackingUrlRaw,
    trackingUrl,
  };
}

export type SwissPostFulfillmentTrackingGuard =
  | { ok: true }
  | {
      ok: false;
      reason: "tracking_missing" | "tracking_is_stockx_awb" | "tracking_not_swiss_post";
      message: string;
    };

function compactTracking(raw: unknown): string {
  return String(raw ?? "").replace(/[\s.]/g, "").toUpperCase();
}

/**
 * Owner rule (absolute): the tracking a customer receives is ONLY ever a Swiss Post number.
 * A StockX inbound AWB must never reach a Shopify fulfillment.
 *
 * Pure guard for the last step before `fulfillmentCreate`: refuses an empty number, a number
 * equal to any known StockX AWB of the match, and anything that does not look like a
 * Swiss Post ident (`99.xx.xxxxxx...`, 18 digits starting with 99).
 */
export function guardSwissPostFulfillmentTracking(opts: {
  trackingNumber?: string | null;
  knownStockxAwbs?: Array<string | null | undefined>;
}): SwissPostFulfillmentTrackingGuard {
  const trackingNumber = String(opts.trackingNumber ?? "").trim();
  if (!trackingNumber) {
    return { ok: false, reason: "tracking_missing", message: "No tracking number for the customer fulfillment." };
  }
  const compact = compactTracking(trackingNumber);
  for (const known of opts.knownStockxAwbs ?? []) {
    const k = compactTracking(known);
    if (k && k === compact) {
      return {
        ok: false,
        reason: "tracking_is_stockx_awb",
        message:
          "Refused: the tracking is the inbound StockX AWB. Customers only ever get the Swiss Post number.",
      };
    }
  }
  if (!looksLikeSwissPostIdent(trackingNumber)) {
    return {
      ok: false,
      reason: "tracking_not_swiss_post",
      message:
        "Refused: the tracking is not a Swiss Post number (Swiss Post label missing or skipped). No fulfillment created.",
    };
  }
  return { ok: true };
}
