/**
 * The dropshipping mode of the portal (the partner keeps his stock and ships himself; catalogue feed, orders,
 * invoices) is offered later, to depositors we know well. Until then only the partners already working that way
 * see those pages; everyone else sees them locked, with a request for access. Keys in PARTNER_DROPSHIP_KEYS
 * (comma-separated, case-insensitive); default: the historical dropshipping partners. The API they feed is not
 * affected by this: it is a navigation and page gate only.
 */
const DEFAULT_KEYS = ["NER", "XNT", "THE"];

export function partnerHasDropshipping(partnerKey: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!partnerKey) return false;
  const raw = env.PARTNER_DROPSHIP_KEYS;
  const keys = raw === undefined ? DEFAULT_KEYS : raw.split(",").map((k) => k.trim().toUpperCase()).filter(Boolean);
  return keys.includes(partnerKey.trim().toUpperCase());
}

/** Portal paths of the dropshipping mode (the access page itself is open to everyone). */
export const DROPSHIPPING_PATHS = ["/partners/dropshipping", "/partners/catalog", "/partners/orders", "/partners/galaxus-shipments", "/partners/galaxus-direct-delivery", "/partners/invoices"];
export const DROPSHIPPING_ACCESS_PATH = "/partners/dropshipping/acces";

export function isLockedDropshippingPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  if (pathname === DROPSHIPPING_ACCESS_PATH || pathname.startsWith(`${DROPSHIPPING_ACCESS_PATH}/`)) return false;
  return DROPSHIPPING_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Partners whose « sold » history tab is hidden on the dropshipping orders screen (they only process what is to ship).
 * PARTNER_HIDE_SOLD_HISTORY_KEYS, comma-separated, case-insensitive; default XNT. Read on the server, handed to the page.
 */
const DEFAULT_HIDE_SOLD_HISTORY_KEYS = ["XNT"];

export function partnerHidesSoldHistory(partnerKey: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!partnerKey) return false;
  const raw = env.PARTNER_HIDE_SOLD_HISTORY_KEYS;
  const keys = raw === undefined ? DEFAULT_HIDE_SOLD_HISTORY_KEYS : raw.split(",").map((k) => k.trim().toUpperCase()).filter(Boolean);
  return keys.includes(partnerKey.trim().toUpperCase());
}
