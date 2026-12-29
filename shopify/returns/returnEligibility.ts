/** Public portal: every item is returnable since 23.12 (see resolveReturnExcludeReason); the CHF 650 mark is kept for reporting. */
export const PUBLIC_RETURN_MAX_UNIT_PRICE_CHF = 650;

export type ReturnExcludeReason = "PRICE_OVER_LIMIT" | "SALE_OR_PROMO" | "FINAL_SALE";

export type ReturnEligibilityInput = {
  sku?: string | null;
  /** What the customer paid for one unit, after every discount (codes, automatic discounts). */
  unitAmount: number | null;
  /**
   * The unit price before any discount (Shopify originalUnitPrice). A struck price is judged against it: a discount
   * code or an automatic discount (FIRST10, Google « GSF-SPD-… ») never turns a pair into a sale item.
   */
  listUnitAmount?: number | null;
  currencyCode?: string | null;
  compareAtPrice?: number | null;
  delivery48h?: string | null;
  priceLocked?: string | null;
  productTags?: string[] | null;
  collectionHandles?: string[] | null;
};

function isTruthyMetafield(value: string | null | undefined): boolean {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

function normalizeHandle(value: string): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

/**
 * « hors-soldes », « non-soldes », « sans soldes »: a collection or tag that says the pair is NOT on sale (Théo, 23.12:
 * the Christmas collection « noel-10-hors-soldes » blocked a return because it contains the word « soldes »).
 */
const NOT_ON_SALE = /(?:^|[^a-z])(?:hors|non|sans|excl|exclu|excluding|except|no|not)[-_\s]*(?:les[-_\s]*)?soldes?\b/;

/** Soldes / liquidation / archive collection handles + loose match. A discount campaign is never one. */
export function isSaleCollectionHandle(handle: string): boolean {
  const h = normalizeHandle(handle);
  if (!h) return false;
  if (NOT_ON_SALE.test(h)) return false;
  if (
    h === "soldes" ||
    h === "soldes-48h" ||
    h === "soldes48h" ||
    h === "liquidation" ||
    h === "archive" ||
    h === "archives"
  ) {
    return true;
  }
  return h.includes("solde") || h.includes("liquidation") || h.includes("archive");
}

export function hasSaleTag(tags: string[] | null | undefined): boolean {
  for (const tag of tags ?? []) {
    const t = normalizeHandle(tag);
    if (!t || NOT_ON_SALE.test(t)) continue;
    if (t.includes("solde") || t.includes("liquidation") || t.includes("archive")) return true;
  }
  return false;
}

/** Prix barré: compare-at meaningfully above the unit price (pass the price before discounts, see listUnitAmount). */
export function hasCompareAtPromo(unitAmount: number | null, compareAtPrice: number | null): boolean {
  if (unitAmount == null || compareAtPrice == null) return false;
  if (!Number.isFinite(unitAmount) || !Number.isFinite(compareAtPrice)) return false;
  return compareAtPrice > unitAmount + 0.01;
}

export function isPriceOverReturnLimit(
  unitAmount: number | null,
  currencyCode: string | null | undefined = "CHF",
  max = PUBLIC_RETURN_MAX_UNIT_PRICE_CHF
): boolean {
  if (unitAmount == null || !Number.isFinite(unitAmount)) return false;
  const currency = String(currencyCode ?? "CHF").trim().toUpperCase() || "CHF";
  // Shop money for this store is CHF; skip hard cut for other currencies.
  if (currency !== "CHF") return false;
  return unitAmount > max;
}

export function isSaleOrPromoItem(input: ReturnEligibilityInput): boolean {
  if (isTruthyMetafield(input.delivery48h)) return true;
  if (isTruthyMetafield(input.priceLocked)) return true;
  if (hasSaleTag(input.productTags)) return true;
  if ((input.collectionHandles ?? []).some(isSaleCollectionHandle)) return true;
  // Prix barré only (FAQ), against the price before discounts: checkout codes and automatic discounts (FIRST10,
  // Google « GSF-SPD-… ») are NOT an exclusion (Théo, 23.12: only base sale prices count as soldes).
  const basePrice = input.listUnitAmount != null && Number.isFinite(input.listUnitAmount) ? input.listUnitAmount : input.unitAmount;
  if (hasCompareAtPromo(basePrice, input.compareAtPrice ?? null)) return true;
  return false;
}

/** A Luxe piece: by its article number, which stays on the order whatever happens to the product, or by its tag. */
export const isFinalSale = (input: Pick<ReturnEligibilityInput, "sku" | "productTags">): boolean =>
  Boolean(input.sku?.startsWith("LUX-")) || (input.productTags ?? []).some((tag) => tag.trim().toLowerCase() === "luxe");

/**
 * Théo, 23.12: every item can be returned (« on va accepter tous les retours, ça sera plus simple »): soldes, 48 h
 * pairs, our own stock, discounts, prices over CHF 650. Only the 14-day window after delivery applies (returnWindow.ts).
 * The detectors above (sale, struck price, price limit) stay for reporting; they no longer exclude anything.
 * One exception (Théo, 29.12): the Luxe pieces are a final sale. Only for Swiss deliveries: an EU order never comes
 * here (createAndOpenReturn, 14-day withdrawal right).
 */
export function resolveReturnExcludeReason(
  input: ReturnEligibilityInput
): ReturnExcludeReason | null {
  return isFinalSale(input) ? "FINAL_SALE" : null;
}

export function splitReturnableByEligibility<T extends ReturnEligibilityInput>(
  lines: T[]
): {
  allowed: T[];
  excluded: Array<T & { excludeReason: ReturnExcludeReason }>;
} {
  const allowed: T[] = [];
  const excluded: Array<T & { excludeReason: ReturnExcludeReason }> = [];
  for (const line of lines) {
    const reason = resolveReturnExcludeReason(line);
    if (reason) excluded.push({ ...line, excludeReason: reason });
    else allowed.push(line);
  }
  return { allowed, excluded };
}
