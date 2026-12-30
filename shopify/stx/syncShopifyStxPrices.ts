import { prisma, prismaDirect } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { deriveStockxRawAskFromStoredBuyPrice } from "@/galaxus/pricing/suggestedSellPrice";
import {
  calcShopifySellPrice,
  resolveStxWebsiteSellPrices,
} from "@/shopify/pricing/calcShopifySellPrice";
import { resolveShopifyStxListingProviderKey } from "@/galaxus/supplier/providerKey";
import { findShopifyVariantByGtin } from "@/shopify/restock/shopifyRestockInventory";
import { isAdminOnlyShopifyVariant } from "@/shopify/protection/adminOnlyProducts";
import { sameLotSize } from "@/shopify/stx/lotHandle";
import { loadPhysicalQtyByVariantId } from "@/shopify/inventory/expressRepriceSync";
import {
  readLastPushedExpress,
  sameShopifyPush,
  shopifyPushMetadata,
} from "@/shopify/stx/lastPushed";

const VARIANT_PRICE_MUTATION = /* GraphQL */ `
mutation SyncStxVariantPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id price }
    userErrors { field message }
  }
}
`;

const EXPRESS_METAFIELD_MUTATION = /* GraphQL */ `
mutation SyncStxExpressMetafield($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { id namespace key value }
    userErrors { field message }
  }
}
`;

const EXPRESS_METAFIELD_DELETE_MUTATION = /* GraphQL */ `
mutation DeleteStxExpressMetafield($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    deletedMetafields { ownerId key namespace }
    userErrors { field message }
  }
}
`;

/**
 * Remove the express option of a variant whose StockX express lane is gone.
 * Pairs we physically hold keep theirs (their express price is not StockX's).
 * Returns an error message so the caller does not record the push as done.
 */
async function removeShopifyExpressPrice(variantId: string): Promise<string | null> {
  try {
    const physical = await loadPhysicalQtyByVariantId([variantId]);
    if ((physical.get(variantId) ?? 0) > 0) return null;
    const res = await shopifyGraphQL<{
      metafieldsDelete: { userErrors: Array<{ message: string }> };
    }>(EXPRESS_METAFIELD_DELETE_MUTATION, {
      metafields: [{ ownerId: variantId, namespace: "custom", key: "express_price" }],
    });
    const errors = [...(res.errors ?? []), ...(res.data?.metafieldsDelete?.userErrors ?? [])];
    return errors.length ? errors.map((e) => e.message).join("; ") : null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const PRICE_LOCK_QUERY = /* GraphQL */ `
query StxPriceLock($id: ID!) {
  productVariant(id: $id) {
    id
    metafield(namespace: "custom", key: "price_locked") { value }
  }
}
`;

const PRODUCT_BY_HANDLE_QUERY = /* GraphQL */ `
query StxProductByHandle($query: String!) {
  products(first: 1, query: $query) {
    nodes {
      id
      handle
      variants(first: 250) {
        nodes {
          id
          title
          sku
          product { id }
          usSize: metafield(namespace: "custom", key: "us_size") { value }
        }
      }
    }
  }
}
`;

export type SyncShopifyStxPriceResult = {
  gtin: string;
  ok: boolean;
  reason?: string;
  normalPrice?: number;
  expressPrice?: number | null;
};

export type SyncShopifyStxPendingResult = {
  supplierVariantId: string;
  ok: boolean;
  reason?: string;
  matchedVariantId?: string | null;
  normalPrice?: number;
  expressPrice?: number | null;
};

function toNumber(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Last Shopify price we recorded pushing for this providerKey, if any. Lets the
 * sync skip a redundant Shopify write when the computed price has not moved.
 * Best-effort: returns null if the delegate is absent (e.g. in unit tests).
 */
async function readLastPushedShopifyPrice(input: {
  providerKey?: string | null;
  gtin?: string | null;
  supplierVariantId?: string | null;
}): Promise<{ price: number | null; express: number | null | undefined }> {
  const none = { price: null, express: undefined };
  const key = resolveShopifyStxListingProviderKey(input);
  if (!key) return none;
  const cls = (prisma as any).channelListingState;
  if (!cls?.findUnique) return none;
  try {
    const row = await cls.findUnique({
      where: { channel_providerKey: { channel: "SHOPIFY", providerKey: key } },
      select: { lastPushedPrice: true, metadataJson: true },
    });
    const v = row?.lastPushedPrice == null ? null : Number(row.lastPushedPrice);
    return {
      price: Number.isFinite(v as number) ? (v as number) : null,
      express: readLastPushedExpress(row?.metadataJson),
    };
  } catch {
    return none;
  }
}

/**
 * Record a Shopify price push on ChannelListingState so the nightly worker can
 * skip anything already fresh (see shopifyStxPriceSyncWorker MIN_AGE_HOURS) and
 * so the next sync can diff against it. Only non-null ids are written, so a
 * skip-path record never clobbers a known variant/product id. Never sets stock
 * or status — inventory ownership stays with the sold-check flow.
 */
async function recordShopifyStxPush(input: {
  providerKey: string | null | undefined;
  supplierVariantId?: string | null;
  gtin: string | null;
  variantId?: string | null;
  productId?: string | null;
  price: number;
  expressPrice: number | null;
}): Promise<void> {
  const key = resolveShopifyStxListingProviderKey({
    providerKey: input.providerKey,
    gtin: input.gtin,
    supplierVariantId: input.supplierVariantId,
  });
  if (!key) return;
  const cls = (prisma as any).channelListingState;
  if (!cls?.upsert) return;
  const now = new Date();
  const common = {
    supplierVariantId: input.supplierVariantId ?? undefined,
    gtin: input.gtin ?? undefined,
    externalVariantId: input.variantId ?? undefined,
    externalProductId: input.productId ?? undefined,
    lastPushedPrice: input.price,
    metadataJson: shopifyPushMetadata(input.expressPrice),
    lastSyncedAt: now,
    lastError: null,
  };
  try {
    await cls.upsert({
      where: { channel_providerKey: { channel: "SHOPIFY", providerKey: key } },
      create: { channel: "SHOPIFY", providerKey: key, ...common },
      update: common,
    });
  } catch {
    /* best-effort — a failed bookkeeping write must not fail the price sync */
  }
}

/**
 * Stamp a freshness marker for a GTIN we could not price this cycle
 * (no Shopify variant, ambiguous, locked, admin-only, no computed price).
 *
 * Without this, such GTINs keep a NULL lastSyncedAt forever. The worker orders
 * `lastSyncedAt ASC NULLS FIRST`, so ~100k permanently-unmatchable GTINs would
 * sit at the head of every cycle, re-attempted endlessly and starving the
 * variants that actually need a price. Stamping lastSyncedAt (without touching
 * lastPushedPrice) lets the 48h skip drop them out of the head, while still
 * re-checking every 48h in case the Shopify variant appears later. This is what
 * keeps the steady-state queue bounded.
 */
async function recordShopifyStxSkip(
  providerKey: string | null | undefined,
  gtin: string | null,
  reason: string,
  supplierVariantId?: string | null
): Promise<void> {
  const key = resolveShopifyStxListingProviderKey({
    providerKey,
    gtin,
    supplierVariantId,
  });
  if (!key) return;
  const cls = (prisma as any).channelListingState;
  if (!cls?.upsert) return;
  const now = new Date();
  try {
    await cls.upsert({
      where: { channel_providerKey: { channel: "SHOPIFY", providerKey: key } },
      create: {
        channel: "SHOPIFY",
        providerKey: key,
        gtin: gtin ?? undefined,
        lastSyncedAt: now,
        lastError: reason,
      },
      update: { lastSyncedAt: now, lastError: reason },
    });
  } catch {
    /* best-effort — bookkeeping must never fail the sync */
  }
}

async function readShopifyPriceLocked(variantId: string): Promise<boolean> {
  const { data, errors } = await shopifyGraphQL<{
    productVariant: { metafield: { value: string | null } | null } | null;
  }>(PRICE_LOCK_QUERY, { id: variantId });
  if (errors?.length) return false;
  return String(data?.productVariant?.metafield?.value ?? "").toLowerCase() === "true";
}

async function resolveProductHandle(gtin: string): Promise<string | null> {
  const kv = await prisma.kickDBVariant.findFirst({
    where: { OR: [{ gtin }, { ean: gtin }] },
    select: { product: { select: { urlKey: true } } },
    orderBy: { updatedAt: "desc" },
  });
  return kv?.product?.urlKey ?? null;
}

/** Shopify / KickDB labels that mean a single-SKU product (TCG boxes, accessories). */
export function isOneSizeLabel(raw: string | null | undefined): boolean {
  const value = String(raw ?? "").trim().toUpperCase();
  if (!value) return false;
  if (value === "ONE SIZE" || value === "ONESIZE" || value === "O/S" || value === "OS") {
    return true;
  }
  return /\bONE\s*SIZE\b/.test(value);
}

function isOneSizeShopifySku(sku: string | null | undefined): boolean {
  const value = String(sku ?? "").trim().toUpperCase();
  return value.endsWith("-OS") || value.endsWith("-O/S");
}

/** KickDB often sends sizeUs="US" with no EU size for one-size STX SKUs. */
export function isPlaceholderKickdbOneSize(
  sizeEu?: string | null,
  sizeUs?: string | null
): boolean {
  const eu = String(sizeEu ?? "").trim();
  if (eu && isOneSizeLabel(eu)) return true;
  if (eu) return false;
  const us = String(sizeUs ?? "").trim().toUpperCase();
  return !us || us === "US" || isOneSizeLabel(us);
}

/** Thirds are written .3, .33, .6, .66, .67 or .7; "42.0" is 42. */
function decimals(d: string): string {
  if (/^0+$/.test(d)) return "";
  if (/^3[34]?3*$/.test(d)) return ".33";
  if (/^(?:7|6+7?)$/.test(d)) return ".67";
  return `.${d.replace(/0+$/, "")}`;
}

/**
 * A size name without its writing: two names are the same size when their keys are equal, and only then.
 *
 *   "EU 42 2/3", "42,67", "42.7" → "42.67"     "US M 9.0" → "9"     "US 2XLT" → "XXLT", "3XT2" → "XXXLT2", "ASIA S" → "S"
 *
 * Until 2026-12-30 one shared number was enough: on a page without the 42 2/3, its price went to the 42 (18 of 1,000
 * sizes carried two StockX sizes), and a PSA 9 could take the price of a BGS 9.
 * Our own page title "/L" is "M/L": the maker of the pages took the M for « men's ».
 */
export function sizeLabelKey(value: string | null | undefined): string {
  return String(value ?? "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:US|EU|UK|ASIA|JP|KR|CN|SIZE)\b ?/, "")
    .replace(/^[MW] (?=\d)/, "")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/(\d) ?(?:1\/3|⅓)/g, "$1.33")
    .replace(/(\d) ?(?:2\/3|⅔)/g, "$1.67")
    .replace(/(\d) ?(?:1\/2|½)/g, "$1.5")
    .replace(/(\d)\.(\d+)/g, (_, n, d) => `${n}${decimals(d)}`)
    .replace(/^\/(?=[SLX])/, "M/")
    .replace(/(^|\/)([2-6])X(?:L|(?=T))/g, (_, lead, n) => `${lead}${"X".repeat(Number(n))}L`);
}

/** The name StockX gives a size: its EU size where it has one, else its own. */
export function stockxSizeName(s: { sizeEu?: string | null; sizeUs?: string | null; sizeRaw?: string | null }): string | null {
  const eu = sizeLabelKey(s.sizeEu);
  return eu && eu !== sizeLabelKey(s.sizeUs) ? `EU ${eu}` : (s.sizeUs ?? s.sizeRaw ?? null);
}

const LETTER_SIZE = /^(?:X*S|M|X*L)$/;
const NUMBER_SIZE = /^\d+(?:\.\d+)?$/;

/**
 * Do the two names say two different sizes? Then a shared barcode proves nothing: StockX moves barcodes to the next size
 * (47 1/3 and 48 on 2026-12-30), and the customer who orders a 38 must not receive the 38.5.
 */
export function sizesContradict(stockxName: string | null | undefined, title: string | null | undefined): boolean {
  const a = sizeLabelKey(stockxName);
  const b = sizeLabelKey(title);
  if (!a || !b || a === b) return false;
  if (LETTER_SIZE.test(a) && LETTER_SIZE.test(b)) return true;
  return /^\s*EU\b/i.test(String(stockxName)) && NUMBER_SIZE.test(a) && NUMBER_SIZE.test(b);
}

/**
 * Pick the single Shopify variant that is this StockX size: its EU size is the title, else its own name is.
 * Returns null when 0 or >1 candidates — never guess under ambiguity.
 */
export function pickShopifyVariantBySize<
  T extends {
    title?: string | null;
    sku?: string | null;
    usSize?: { value: string | null } | null;
  },
>(variants: T[], sizeEu?: string | null, sizeUs?: string | null): T | null {
  const only = (list: T[]): T | null => (list.length === 1 ? list[0]! : null);
  const placeholder = isPlaceholderKickdbOneSize(sizeEu, sizeUs);
  const eu = sizeLabelKey(sizeEu);
  // The EU size is the title of the page: found there, or not on the page. Its US number says nothing more: our women's
  // pages carry the men's number, so an EU 40 (US W 8) missing from the page gave its price to the 41 1/3.
  // (A few brands have no EU size at StockX and repeat the US one there: read as a US name.)
  const us = sizeLabelKey(sizeUs);
  if (eu && eu !== us && !placeholder) return only(variants.filter((v) => sizeLabelKey(v.title) === eu));
  if (us && !placeholder) {
    // No EU size at StockX (clothing, cards, wide fits): the page carries StockX's own name. Its US size is empty for
    // every M (read as « men's »), so the price and stock of an M were never followed without a barcode (2026-12-30).
    const byName = variants.filter((v) => sizeLabelKey(v.title) === us);
    if (byName.length > 0) return only(byName);
    return /^US W \d/i.test(String(sizeUs).trim()) ? null : only(variants.filter((v) => sizeLabelKey(v.usSize?.value) === us));
  }

  if (placeholder) {
    const oneSize = variants.filter(
      (v) => isOneSizeLabel(v.title) || isOneSizeShopifySku(v.sku)
    );
    if (oneSize.length === 1) return oneSize[0]!;
    if (variants.length === 1) return variants[0]!;
  }

  return null;
}

async function findShopifyVariantByHandleAndSize(input: {
  handle: string;
  sizeEu?: string | null;
  sizeUs?: string | null;
}): Promise<
  | {
      variantId: string;
      productId: string;
    }
  | null
> {
  const handle = String(input.handle ?? "").trim();
  if (!handle) return null;
  const { data, errors } = await shopifyGraphQL<{
    products: {
      nodes: Array<{
        id: string;
        handle: string | null;
        variants: {
          nodes: Array<{
            id: string;
            title: string | null;
            sku: string | null;
            product: { id: string } | null;
            usSize: { value: string | null } | null;
          }>;
        };
      }>;
    };
  }>(PRODUCT_BY_HANDLE_QUERY, { query: `handle:${handle}` });
  if (errors?.length) return null;
  const product =
    (data?.products?.nodes ?? []).find((node) => String(node.handle ?? "").trim() === handle) ?? null;
  if (!product) return null;
  const variants = product.variants?.nodes ?? [];
  const hit = pickShopifyVariantBySize(variants, input.sizeEu, input.sizeUs);
  if (hit?.id && hit.product?.id) return { variantId: hit.id, productId: hit.product.id };
  return null;
}

/**
 * Normal + express Shopify sell prices for one STX row, using the locked
 * formula. Exported so the batched one-shot reprice computes prices identically
 * to SSE ingest and the nightly worker — a single source of pricing truth.
 */
export function computeStxSellPrices(input: {
  stxRow: {
    deliveryType: string | null;
    price: unknown;
    standardBuyPrice: unknown;
    expressBuyPrice: unknown;
    supplierProductName: string | null;
    supplierBrand: string | null;
  };
  productHandle: string | null;
}): { normalSell: number | null; expressSell: number | null } {
  return computeSellPrices(input);
}

function computeSellPrices(input: {
  stxRow: {
    deliveryType: string | null;
    price: unknown;
    standardBuyPrice: unknown;
    expressBuyPrice: unknown;
    supplierProductName: string | null;
    supplierBrand: string | null;
  };
  productHandle: string | null;
}): { normalSell: number | null; expressSell: number | null } {
  const resolved = resolveStxWebsiteSellPrices({
    standardBuyPrice: toNumber(input.stxRow.standardBuyPrice),
    expressBuyPrice: toNumber(input.stxRow.expressBuyPrice),
    fallbackBuyPrice: toNumber(input.stxRow.price),
    deliveryType: input.stxRow.deliveryType,
    calcFromBuy: (buyPrice, isExpress) =>
      calcSellFromBuy(
        buyPrice,
        input.productHandle,
        input.stxRow.supplierProductName,
        input.stxRow.supplierBrand,
        isExpress
      ),
  });
  const flat = flatSellChfForName(input.stxRow.supplierProductName);
  if (flat != null && resolved.normalSell != null) {
    return {
      normalSell: flat,
      expressSell: resolved.expressSell != null ? Math.max(resolved.expressSell, flat) : null,
    };
  }
  return { normalSell: resolved.normalSell, expressSell: resolved.expressSell };
}

/** Fixed website sell price (CHF) for hand-picked pairs, applied on every TS price writer. */
const FLAT_SELL_RULES: Array<{ re: RegExp; chf: number }> = [
  { re: /^UGG Lowmel (Chestnut|Sand|Black) \(Women's\)$/i, chf: 229 },
];

export function flatSellChfForName(name: string | null | undefined): number | null {
  const n = String(name ?? "").trim();
  if (!n) return null;
  return FLAT_SELL_RULES.find((r) => r.re.test(n))?.chf ?? null;
}

/** Write express money + flip express_available so theme never shows stale/inverted price. */
async function writeShopifyExpressPrice(
  variantId: string,
  expressSell: number
): Promise<string | null> {
  const expressValue = JSON.stringify({
    amount: expressSell.toFixed(2),
    currency_code: "CHF",
  });
  const mf = await shopifyGraphQL<{
    metafieldsSet: { userErrors: Array<{ message: string }> };
  }>(EXPRESS_METAFIELD_MUTATION, {
    metafields: [
      {
        ownerId: variantId,
        namespace: "custom",
        key: "express_price",
        type: "money",
        value: expressValue,
      },
      {
        ownerId: variantId,
        namespace: "custom",
        key: "express_available",
        type: "boolean",
        value: "true",
      },
    ],
  });
  const mfErrors = mf.errors ?? [];
  const mfUe = mf.data?.metafieldsSet?.userErrors ?? [];
  if (mfErrors.length || mfUe.length) {
    return [...mfErrors, ...mfUe].map((e) => e.message).join("; ");
  }
  return null;
}

function calcSellFromBuy(
  buyPrice: number,
  productHandle: string | null,
  productName: string | null,
  brand: string | null,
  isExpress: boolean
): number | null {
  const stockxRaw = deriveStockxRawAskFromStoredBuyPrice(buyPrice, {
    slug: productHandle,
    urlKey: productHandle,
    name: productName,
  });
  if (stockxRaw == null) return null;
  return calcShopifySellPrice({
    stockxRaw,
    productHandle,
    productName,
    brand,
    isExpress,
  });
}

export async function syncShopifyStxPricesForGtin(gtin: string): Promise<SyncShopifyStxPriceResult> {
  const cleanGtin = String(gtin ?? "").trim();
  if (!cleanGtin) return { gtin: cleanGtin, ok: false, reason: "empty_gtin" };

  const stxRow = await prisma.supplierVariant.findFirst({
    where: {
      gtin: cleanGtin,
      supplierVariantId: { startsWith: "stx_" },
    },
    orderBy: { updatedAt: "desc" },
    select: {
      supplierVariantId: true,
      providerKey: true,
      supplierProductName: true,
      supplierBrand: true,
      deliveryType: true,
      price: true,
      standardBuyPrice: true,
      expressBuyPrice: true,
      sizeRaw: true,
    },
  });
  if (!stxRow) return { gtin: cleanGtin, ok: false, reason: "no_stx_row" };

  // Diff-skip before any Shopify call: if the price has not moved since our last
  // recorded push, refresh the freshness stamp and return. This is the common
  // case on the nightly full sweep and saves 3–4 Shopify round-trips per GTIN.
  const providerKey = stxRow.providerKey ?? null;
  const handleForCalc =
    (await resolveProductHandle(cleanGtin)) ?? null;
  const preview = computeSellPrices({
    stxRow: {
      deliveryType: stxRow.deliveryType ?? null,
      price: stxRow.price,
      standardBuyPrice: stxRow.standardBuyPrice,
      expressBuyPrice: stxRow.expressBuyPrice,
      supplierProductName: stxRow.supplierProductName ?? null,
      supplierBrand: stxRow.supplierBrand ?? null,
    },
    productHandle: handleForCalc,
  });
  if (preview.normalSell != null) {
    const lastPushed = await readLastPushedShopifyPrice({
      providerKey,
      gtin: cleanGtin,
      supplierVariantId: stxRow.supplierVariantId ?? null,
    });
    if (sameShopifyPush(lastPushed, preview)) {
      await recordShopifyStxPush({
        providerKey,
        supplierVariantId: stxRow.supplierVariantId ?? null,
        gtin: cleanGtin,
        price: preview.normalSell,
        expressPrice: preview.expressSell,
      });
      return {
        gtin: cleanGtin,
        ok: true,
        reason: "price_unchanged",
        normalPrice: preview.normalSell,
        expressPrice: preview.expressSell,
      };
    }
  }

  const { match: barcodeMatch, ambiguous } = await findShopifyVariantByGtin(cleanGtin);
  if (ambiguous) {
    await recordShopifyStxSkip(
      providerKey,
      cleanGtin,
      "ambiguous_shopify_variant",
      stxRow.supplierVariantId ?? null
    );
    return { gtin: cleanGtin, ok: false, reason: "ambiguous_shopify_variant" };
  }

  if (
    barcodeMatch?.productHandle &&
    handleForCalc &&
    !sameLotSize(handleForCalc, barcodeMatch.productHandle)
  ) {
    await recordShopifyStxSkip(
      providerKey,
      cleanGtin,
      "lot_size_mismatch",
      stxRow.supplierVariantId ?? null
    );
    return { gtin: cleanGtin, ok: false, reason: "lot_size_mismatch" };
  }

  // Barcodes are optional on Shopify (we create every size even without one).
  // When barcode lookup misses, fall back to handle + EU/US size — same path
  // the no-GTIN sync already uses — so empty barcodes don't strand in-stock sizes.
  let variantId: string | null = barcodeMatch?.variantId ?? null;
  let productId: string | null = barcodeMatch?.productId ?? null;
  let productHandleHint: string | null = barcodeMatch?.productHandle ?? null;
  let matchedBySize = false;
  if (!variantId || !productId) {
    const kv = await prisma.kickDBVariant.findFirst({
      where: { OR: [{ gtin: cleanGtin }, { ean: cleanGtin }] },
      select: {
        sizeEu: true,
        sizeUs: true,
        product: { select: { urlKey: true } },
      },
      orderBy: { updatedAt: "desc" },
    });
    const handle = kv?.product?.urlKey ?? handleForCalc;
    const sizeHit =
      handle != null
        ? await findShopifyVariantByHandleAndSize({
            handle,
            sizeEu: kv?.sizeEu ?? stxRow.sizeRaw ?? null,
            sizeUs: kv?.sizeUs ?? null,
          })
        : null;
    if (!sizeHit?.variantId || !sizeHit.productId) {
      await recordShopifyStxSkip(
        providerKey,
        cleanGtin,
        "no_shopify_variant",
        stxRow.supplierVariantId ?? null
      );
      return { gtin: cleanGtin, ok: false, reason: "no_shopify_variant" };
    }
    variantId = sizeHit.variantId;
    productId = sizeHit.productId;
    productHandleHint = handle;
    matchedBySize = true;
  }

  if (await readShopifyPriceLocked(variantId)) {
    await recordShopifyStxSkip(
      providerKey,
      cleanGtin,
      "price_locked",
      stxRow.supplierVariantId ?? null
    );
    return { gtin: cleanGtin, ok: false, reason: "price_locked" };
  }

  if (isAdminOnlyShopifyVariant(variantId, productId)) {
    await recordShopifyStxSkip(
      providerKey,
      cleanGtin,
      "admin_only_product",
      stxRow.supplierVariantId ?? null
    );
    return { gtin: cleanGtin, ok: false, reason: "admin_only_product" };
  }

  const productHandle =
    (await resolveProductHandle(cleanGtin)) ?? productHandleHint;
  const { normalSell, expressSell } = computeSellPrices({
    stxRow: {
      deliveryType: stxRow.deliveryType ?? null,
      price: stxRow.price,
      standardBuyPrice: stxRow.standardBuyPrice,
      expressBuyPrice: stxRow.expressBuyPrice,
      supplierProductName: stxRow.supplierProductName ?? null,
      supplierBrand: stxRow.supplierBrand ?? null,
    },
    productHandle,
  });

  if (normalSell == null) {
    await recordShopifyStxSkip(
      providerKey,
      cleanGtin,
      "no_computed_normal_price",
      stxRow.supplierVariantId ?? null
    );
    return { gtin: cleanGtin, ok: false, reason: "no_computed_normal_price" };
  }

  const { errors, data } = await shopifyGraphQL<{
    productVariantsBulkUpdate: { userErrors: Array<{ message: string }> };
  }>(VARIANT_PRICE_MUTATION, {
    productId,
    variants: [
      {
        id: variantId,
        price: normalSell.toFixed(2),
      },
    ],
  });
  if (errors?.length) {
    return { gtin: cleanGtin, ok: false, reason: errors.map((e) => e.message).join("; ") };
  }
  const ue = data?.productVariantsBulkUpdate?.userErrors ?? [];
  if (ue.length) {
    return { gtin: cleanGtin, ok: false, reason: ue.map((e) => e.message).join("; ") };
  }

  if (expressSell != null) {
    const err = await writeShopifyExpressPrice(variantId, expressSell);
    if (err) {
      return {
        gtin: cleanGtin,
        ok: false,
        reason: err,
        normalPrice: normalSell,
      };
    }
  } else {
    const err = await removeShopifyExpressPrice(variantId);
    if (err) return { gtin: cleanGtin, ok: false, reason: err, normalPrice: normalSell };
  }

  await recordShopifyStxPush({
    providerKey,
    supplierVariantId: stxRow.supplierVariantId ?? null,
    gtin: cleanGtin,
    variantId,
    productId,
    price: normalSell,
    expressPrice: expressSell,
  });

  return {
    gtin: cleanGtin,
    ok: true,
    reason: matchedBySize ? "matched_by_size" : undefined,
    normalPrice: normalSell,
    expressPrice: expressSell,
  };
}

/**
 * In-stock STX rows with no GTIN that are on Shopify (via KickDB mapping).
 * Same freshness ordering as the nightly GTIN worker — PENDING_GTIN is not
 * "feed-only"; it just cannot be keyed by barcode.
 */
export async function loadInStockStxNoGtinSupplierVariantIds(options: {
  onlyOnShopify?: boolean;
  minAgeHours?: number;
  limit?: number;
  /** Override pooled ~2min cancel — worker passes 300s. */
  statementTimeoutSec?: number;
}): Promise<string[]> {
  const onlyOnShopify = options.onlyOnShopify !== false;
  const minAgeHours = Math.max(0, Number(options.minAgeHours ?? 48));
  const limit = Math.max(1, Math.floor(Number(options.limit ?? 500)));
  const timeoutSec = Math.max(60, Math.floor(Number(options.statementTimeoutSec ?? 300)));
  const shopifyClause = onlyOnShopify
    ? `AND sss."syncStatus" = 'synced'
       AND sss."shopifyProductId" IS NOT NULL`
    : "";
  const ageClause =
    minAgeHours <= 0
      ? ""
      : `AND (cls."lastSyncedAt" IS NULL
            OR cls."lastSyncedAt" < NOW() - (${Math.round(minAgeHours)} * INTERVAL '1 hour'))`;
  // CLS-first: full-catalog LEFT JOIN + regex ORDER BY times out (57014).
  const rows = await prismaDirect.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${timeoutSec}s'`);
      return tx.$queryRawUnsafe<Array<{ supplierVariantId: string }>>(`
    SELECT sv."supplierVariantId"
    FROM "public"."ChannelListingState" cls
    INNER JOIN "public"."SupplierVariant" sv
      ON sv."supplierVariantId" = cls."supplierVariantId"
    INNER JOIN "public"."VariantMapping" m
      ON m."supplierVariantId" = sv."supplierVariantId"
    INNER JOIN "public"."KickDBVariant" kv ON kv."id" = m."kickdbVariantId"
    INNER JOIN "public"."KickDBProduct" p ON p."id" = kv."productId"
    INNER JOIN "public"."ShopifySyncState" sss
      ON sss."kickdbProductId" = p."kickdbProductId"
    WHERE cls."channel" = 'SHOPIFY'
      ${ageClause}
      AND sv."supplierVariantId" LIKE 'stx_%'
      AND sv."gtin" IS NULL
      AND sv."stock" > 0
      AND coalesce(sv."manualLock", false) = false
      AND coalesce(sv."standardBuyPrice", sv."price") > 0
      ${shopifyClause}
    ORDER BY cls."lastSyncedAt" ASC NULLS FIRST, sv."stock" DESC
    LIMIT ${limit}
  `);
    },
    { timeout: (timeoutSec + 30) * 1000, maxWait: 30_000 }
  );
  return rows
    .map((r) => String(r.supplierVariantId ?? "").trim())
    .filter((id) => id.startsWith("stx_"));
}

/**
 * Fallback path for STX rows that exist in DB but still have no GTIN:
 * resolve Shopify variant by product handle + size, then apply normal/express
 * pricing (unless custom.price_locked is true).
 */
export async function syncShopifyStxPricesForSupplierVariantIds(
  supplierVariantIds: string[]
): Promise<{
  synced: number;
  skipped: number;
  failed: number;
  results: SyncShopifyStxPendingResult[];
}> {
  const ids = Array.from(
    new Set(
      supplierVariantIds
        .map((id) => String(id ?? "").trim())
        .filter((id) => id.startsWith("stx_"))
    )
  );
  const results: SyncShopifyStxPendingResult[] = [];
  for (const supplierVariantId of ids) {
    const row = await prisma.supplierVariant.findFirst({
      where: { supplierVariantId },
      select: {
        supplierVariantId: true,
        providerKey: true,
        gtin: true,
        sizeRaw: true,
        supplierProductName: true,
        supplierBrand: true,
        deliveryType: true,
        price: true,
        standardBuyPrice: true,
        expressBuyPrice: true,
        mappings: {
          orderBy: { updatedAt: "desc" },
          take: 1,
          select: {
            kickdbVariant: {
              select: {
                sizeEu: true,
                sizeUs: true,
                product: { select: { urlKey: true } },
              },
            },
          },
        },
      },
    });
    if (!row) {
      results.push({ supplierVariantId, ok: false, reason: "no_stx_row" });
      continue;
    }
    if (row.gtin) {
      results.push({ supplierVariantId, ok: false, reason: "has_gtin_use_gtin_path" });
      continue;
    }

    const mapped = row.mappings?.[0]?.kickdbVariant;
    const handle = mapped?.product?.urlKey ?? null;
    if (!handle) {
      results.push({ supplierVariantId, ok: false, reason: "no_kickdb_handle" });
      continue;
    }

    const match = await findShopifyVariantByHandleAndSize({
      handle,
      sizeEu: mapped?.sizeEu ?? row.sizeRaw,
      sizeUs: mapped?.sizeUs ?? null,
    });
    if (!match?.variantId || !match.productId) {
      await recordShopifyStxSkip(row.providerKey, null, "no_shopify_variant_by_size", supplierVariantId);
      results.push({ supplierVariantId, ok: false, reason: "no_shopify_variant_by_size" });
      continue;
    }

    if (await readShopifyPriceLocked(match.variantId)) {
      await recordShopifyStxSkip(row.providerKey, null, "price_locked", supplierVariantId);
      results.push({
        supplierVariantId,
        ok: false,
        reason: "price_locked",
        matchedVariantId: match.variantId,
      });
      continue;
    }

    if (isAdminOnlyShopifyVariant(match.variantId, match.productId)) {
      await recordShopifyStxSkip(row.providerKey, null, "admin_only_product", supplierVariantId);
      results.push({
        supplierVariantId,
        ok: false,
        reason: "admin_only_product",
        matchedVariantId: match.variantId,
      });
      continue;
    }

    const { normalSell, expressSell } = computeSellPrices({
      stxRow: {
        deliveryType: row.deliveryType ?? null,
        price: row.price,
        standardBuyPrice: row.standardBuyPrice,
        expressBuyPrice: row.expressBuyPrice,
        supplierProductName: row.supplierProductName ?? null,
        supplierBrand: row.supplierBrand ?? null,
      },
      productHandle: handle,
    });
    if (normalSell == null) {
      await recordShopifyStxSkip(row.providerKey, null, "no_computed_normal_price", supplierVariantId);
      results.push({ supplierVariantId, ok: false, reason: "no_computed_normal_price" });
      continue;
    }

    const lastPushed = await readLastPushedShopifyPrice({
      providerKey: row.providerKey,
      gtin: null,
      supplierVariantId,
    });
    if (sameShopifyPush(lastPushed, { normalSell, expressSell })) {
      await recordShopifyStxPush({
        providerKey: row.providerKey,
        supplierVariantId,
        gtin: null,
        variantId: match.variantId,
        productId: match.productId,
        price: normalSell,
        expressPrice: expressSell,
      });
      results.push({
        supplierVariantId,
        ok: true,
        reason: "price_unchanged",
        matchedVariantId: match.variantId,
        normalPrice: normalSell,
        expressPrice: expressSell,
      });
      continue;
    }

    const update = await shopifyGraphQL<{
      productVariantsBulkUpdate: { userErrors: Array<{ message: string }> };
    }>(VARIANT_PRICE_MUTATION, {
      productId: match.productId,
      variants: [
        {
          id: match.variantId,
          price: normalSell.toFixed(2),
        },
      ],
    });
    if ((update.errors ?? []).length) {
      results.push({
        supplierVariantId,
        ok: false,
        reason: update.errors!.map((e) => e.message).join("; "),
        matchedVariantId: match.variantId,
      });
      continue;
    }
    const updateUe = update.data?.productVariantsBulkUpdate?.userErrors ?? [];
    if (updateUe.length) {
      results.push({
        supplierVariantId,
        ok: false,
        reason: updateUe.map((e) => e.message).join("; "),
        matchedVariantId: match.variantId,
      });
      continue;
    }

    if (expressSell != null) {
      const err = await writeShopifyExpressPrice(match.variantId, expressSell);
      if (err) {
        results.push({
          supplierVariantId,
          ok: false,
          reason: err,
          matchedVariantId: match.variantId,
          normalPrice: normalSell,
        });
        continue;
      }
    } else {
      const err = await removeShopifyExpressPrice(match.variantId);
      if (err) {
        results.push({
          supplierVariantId,
          ok: false,
          reason: err,
          matchedVariantId: match.variantId,
          normalPrice: normalSell,
        });
        continue;
      }
    }

    await recordShopifyStxPush({
      providerKey: row.providerKey ?? null,
      supplierVariantId,
      gtin: row.gtin ?? null,
      variantId: match.variantId,
      productId: match.productId,
      price: normalSell,
      expressPrice: expressSell,
    });

    results.push({
      supplierVariantId,
      ok: true,
      matchedVariantId: match.variantId,
      normalPrice: normalSell,
      expressPrice: expressSell,
    });
  }

  return {
    synced: results.filter((r) => r.ok).length,
    skipped: results.filter((r) => !r.ok && r.reason !== "no_computed_normal_price").length,
    failed: results.filter((r) => !r.ok && r.reason === "no_computed_normal_price").length,
    results,
  };
}

export async function syncShopifyStxPricesForGtins(gtins: string[]): Promise<{
  synced: number;
  skipped: number;
  failed: number;
  results: SyncShopifyStxPriceResult[];
}> {
  const unique = Array.from(new Set(gtins.map((g) => String(g ?? "").trim()).filter(Boolean)));
  const results: SyncShopifyStxPriceResult[] = [];
  for (const gtin of unique) {
    results.push(await syncShopifyStxPricesForGtin(gtin));
  }
  return {
    synced: results.filter((r) => r.ok).length,
    skipped: results.filter((r) => !r.ok && r.reason !== "no_computed_normal_price").length,
    failed: results.filter((r) => !r.ok && r.reason === "no_computed_normal_price").length,
    results,
  };
}
