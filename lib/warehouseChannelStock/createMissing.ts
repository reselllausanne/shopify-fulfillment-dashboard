import { pickPersistedKickdbSizes } from "@/galaxus/kickdb/extract";
import { kickdbVariantMatchesGtin, searchPcktProductsByBarcode, searchStockxProducts } from "@/galaxus/kickdb/client";
import { stxDataSource } from "@/pckt/config";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { enrichBarcode } from "@/lib/warehouseCatalog/enrich";
import { cleanOnlineName, isJunkName, isMarketplaceImage, isThumbnailUrl } from "@/lib/warehouseCatalog/onlineName";
import { siteScope } from "./siteScope";
import { createProductFullFlow } from "@/shopify/restock/createProductFullFlow";
import { ensureManualSizeVariant, isManualPriceRequiredError } from "@/shopify/restock/createManualVariant";
import { publishToSalesChannels } from "@/shopify/restock/createSimpleCatalogProduct";
import { assignGtinToVariantExclusive } from "@/shopify/restock/gtinResolution";
import { standardGtin } from "@/shopify/restock/gtinNormalize";
import { resolveGtinFromLocalSources } from "@/shopify/restock/scanRestockOrchestrator";
import {
  findExistingShopifyProductForCatalogIdentifier,
  findShopifyProductIdByStyleSku,
  pageCarriesArticle,
  pickVariantBySize,
  type ShopifyVariantChoice,
} from "@/shopify/restock/shopifyExistingProduct";
import { findShopifyVariantByGtin } from "@/shopify/restock/shopifyRestockInventory";
import { loadBlockedKeys } from "@/lib/channelSwitch/blocks";
import { tableExists, type Query } from "./load";
import type { Exec } from "./mirror";
import {
  NO_SIZE_VALUE,
  SIZE_OPTION_NAME,
  buildDataListing,
  creationDue,
  euSizeOf,
  groupKeyOf,
  kindOf,
  normStyle,
  usSizeOf,
  type MissingArticle,
} from "./createMissingPlan";

/**
 * The warehouse holds pairs Shopify has no page for (the mirror marks them NOT_ON_SHOPIFY): this makes the page, so
 * any article on the shelf can sell. Stock is never written here: once the barcode sits on a variant, the mirror
 * finds it on its next pass and sets the shelf count, the 48 h flag, the owner and the depositor's price.
 *
 * For each model (same style code = one page), cheapest and surest first:
 *   1. already on Shopify (a scan or another run put the barcode there): nothing to make;
 *   2. StockX knows it (the warehouse item's KickDB link, our tables, the pckt barcode index, then the style code with
 *      an exact match): the normal StockX pipeline makes or completes the page (all sizes, pictures, SEO, alt text,
 *      category), then our barcode goes on the variant of the pair's size;
 *   3. a Shopify page of the same style exists: the missing size is added to it;
 *   4. otherwise the page is made from our data: name, brand, colour, style code, the pictures found for this barcode,
 *      category from the same rules as the StockX classifier, a French description and alt text per picture.
 * What cannot be done without guessing (pointure unknown, no sell price for our own pair, no picture) is left NEEDS_DATA
 * and tried again a day later; never a page with a wrong size or no price.
 */

export type CreateMode = "off" | "dry" | "live";

export function createMissingMode(env: Record<string, string | undefined> = process.env): CreateMode {
  const raw = String(env.WAREHOUSE_SHOPIFY_CREATE ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "dry" || raw === "shadow") return "dry";
  if (raw === "live" || raw === "1" || raw === "on") return "live";
  // Default: follows the mirror. It only makes sense once the mirror writes Shopify.
  return String(env.WAREHOUSE_SHOPIFY_MIRROR ?? "").trim().toLowerCase() === "live" ? "live" : "off";
}

export type ArticleOutcome = {
  gtin: string;
  name: string;
  /** OFF_SITE: not fashion nor a collectible (./siteScope.ts): no page on the website, Galaxus still sells it. */
  status: "DONE" | "FAILED" | "NEEDS_DATA" | "OFF_SITE";
  via: "already" | "stockx" | "stockx-style" | "existing" | "data" | null;
  slug?: string | null;
  productId?: string | null;
  variantId?: string | null;
  detail: string;
};

export type CreateMissingReport = {
  /** Barcodes kept off the website by ./siteScope.ts this run. */
  offSite?: number;
  mode: CreateMode;
  missing: number;
  due: number;
  groupsTried: number;
  outcomes: ArticleOutcome[];
  ms: number;
  skipped?: string;
};

const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;

const MISSING_SQL = `
  SELECT l."gtinKey", l."gtin", c."qty", c."priceChf"::float8 AS "priceChf", c."nextOwner" AS "owner",
         i."name", i."brand", i."styleCode", i."colorway", i."sizeLabel", i."sizeEu", i."sizeUs", i."imageUrl", i."kickdbVariantId",
         e."name" AS "enrichName", e."brand" AS "enrichBrand", e."images" AS "enrichImages",
         s."status" AS "createStatus", s."attempts" AS "createAttempts", s."lastTriedAt"::text AS "createLastTriedAt"
  FROM "WarehouseShopifyListing" l
  JOIN "WarehouseChannelStock" c ON c."gtinKey" = l."gtinKey"
  LEFT JOIN LATERAL (
    SELECT wi.* FROM "WarehouseItem" wi
    WHERE ltrim(regexp_replace(coalesce(wi."gtin", ''), '\\D', '', 'g'), '0') = l."gtinKey" AND wi."status" <> 'MERGED'
    ORDER BY (wi."imageUrl" IS NOT NULL) DESC, wi."updatedAt" DESC LIMIT 1
  ) i ON true
  LEFT JOIN "WarehouseCatalogEnrichment" e ON e."gtinKey" = l."gtinKey"
  LEFT JOIN "WarehouseShopifyCreation" s ON s."gtinKey" = l."gtinKey"
  WHERE l."resolveError" IN ('NOT_ON_SHOPIFY', 'AMBIGUOUS') AND c."qty" > 0
  ORDER BY c."qty" DESC, l."gtinKey"`;


const KICKDB_VARIANT_SQL = `
  SELECT p."urlKey" AS "slug", v."sizeEu", v."sizeUs"
  FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"
  WHERE v."id" = $1 OR v."kickdbVariantId" = $1 LIMIT 1`;

const RECORD_SQL = `
  INSERT INTO "WarehouseShopifyCreation" ("gtinKey", "gtin", "status", "via", "slug", "productId", "variantId", "detail", "attempts", "lastTriedAt", "updatedAt")
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, ${UTC_NOW}, ${UTC_NOW})
  ON CONFLICT ("gtinKey") DO UPDATE SET
    "gtin" = excluded."gtin", "status" = excluded."status", "via" = excluded."via", "slug" = excluded."slug",
    "productId" = excluded."productId", "variantId" = excluded."variantId", "detail" = excluded."detail",
    "attempts" = "WarehouseShopifyCreation"."attempts" + 1, "lastTriedAt" = excluded."lastTriedAt", "updatedAt" = excluded."updatedAt"`;

/** The mirror looks this barcode up again on its next pass (its NOT_ON_SHOPIFY answer is otherwise kept a day). */
/**
 * An article left out for want of a price is due again as soon as it has one. Six daily tries gave up for good: the
 * Booster Bundles priced on 2026-12-28 would never have had a page.
 */
const PRICED_SINCE_SQL = `UPDATE "WarehouseShopifyCreation" s SET "attempts" = 0, "lastTriedAt" = NULL, "updatedAt" = ${UTC_NOW}
  FROM "WarehouseChannelStock" c
  WHERE c."gtinKey" = s."gtinKey" AND c."priceChf" IS NOT NULL AND s."status" = 'NEEDS_DATA' AND s."detail" LIKE '%aucun prix%'`;

const RERESOLVE_SQL = `UPDATE "WarehouseShopifyListing" SET "resolvedAt" = NULL, "resolveError" = NULL, "updatedAt" = ${UTC_NOW} WHERE "gtinKey" = $1`;

const HEARTBEAT_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('shopify-create', ${UTC_NOW}, CASE WHEN $1::text IS NULL THEN ${UTC_NOW} ELSE NULL END, $1::text, $2::jsonb, ${UTC_NOW})
  ON CONFLICT ("id") DO UPDATE SET
    "lastRunAt" = excluded."lastRunAt",
    "lastOkAt" = CASE WHEN $1::text IS NULL THEN excluded."lastRunAt" ELSE "WarehouseChannelStockMeta"."lastOkAt" END,
    "lastError" = excluded."lastError", "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

const PRODUCT_VARIANTS_QUERY = `query WarehouseCreateVariants($id: ID!) {
  product(id: $id) { handle variants(first: 100) { nodes { id title sku barcode price inventoryItem { id } } } }
}`;

const PRODUCT_SET = `mutation WarehouseCreateProduct($input: ProductSetInput!) {
  productSet(synchronous: true, input: $input) {
    product { id handle variants(first: 100) { nodes { id barcode } } }
    userErrors { field message code }
  }
}`;

function images(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v ?? "")).filter((u) => /^https?:\/\//i.test(u));
  return [];
}

async function pageIsFor(productId: string, article: { slug: string; styleCode: string | null }): Promise<boolean> {
  const res = await shopifyGraphQL<{ product: { handle: string; variants: { nodes: { sku: string | null }[] } } | null }>(PRODUCT_VARIANTS_QUERY, { id: productId });
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  const page = res.data?.product;
  return Boolean(page && pageCarriesArticle({ handle: page.handle, skus: page.variants.nodes.map((v) => v.sku) }, article));
}

async function productVariants(productId: string): Promise<ShopifyVariantChoice[]> {
  const res = await shopifyGraphQL<{ product: { variants: { nodes: any[] } } | null }>(PRODUCT_VARIANTS_QUERY, { id: productId });
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  return (res.data?.product?.variants.nodes ?? []).map((v) => ({
    variantId: String(v.id),
    title: v.title ?? null,
    sku: v.sku ?? null,
    barcode: v.barcode ?? null,
    price: v.price ?? null,
    inventoryItemId: v.inventoryItem?.id ?? null,
  }));
}

type StockxHit = { slug: string; via: "stockx" | "stockx-style"; sizeEu: string | null; sizeUs: string | null };

function productSlug(product: any): string | null {
  const s = String(product?.slug ?? product?.urlKey ?? product?.url_key ?? "").trim();
  return s || null;
}

/** StockX, for this exact barcode first; the style code only with an exact match (sizes then from the shelf). */
async function findOnStockx(a: MissingArticle, styleProducts: Map<string, any[]>): Promise<StockxHit | null> {
  if (a.kickdbVariantId) {
    const { prisma } = await import("@/app/lib/prisma");
    const rows = await prisma.$queryRawUnsafe<{ slug: string | null; sizeEu: string | null; sizeUs: string | null }[]>(KICKDB_VARIANT_SQL, a.kickdbVariantId).catch(() => []);
    if (rows[0]?.slug) return { slug: rows[0].slug, via: "stockx", sizeEu: rows[0].sizeEu, sizeUs: rows[0].sizeUs };
  }
  const local = await resolveGtinFromLocalSources(a.gtin).catch(() => null);
  if (local?.slug && (local.source === "kickdb-variant" || local.source === "variant-mapping-kickdb")) {
    return { slug: local.slug, via: "stockx", sizeEu: local.sizeEu, sizeUs: local.sizeUs };
  }
  if (stxDataSource() === "pckt") {
    const codes = [a.gtin];
    if (a.gtin.length === 12) codes.push(`0${a.gtin}`);
    for (const code of codes) {
      const products = await searchPcktProductsByBarcode(code).catch(() => []);
      for (const p of products) {
        const v = (Array.isArray(p?.variants) ? p.variants : []).find((x: any) => kickdbVariantMatchesGtin(x, a.gtin));
        const slug = productSlug(p);
        if (v && slug) {
          const sizes = pickPersistedKickdbSizes(v);
          return { slug, via: "stockx", sizeEu: sizes.sizeEu, sizeUs: sizes.sizeUs };
        }
      }
    }
  }
  const style = normStyle(a.styleCode);
  if (style.length < 5) return null;
  let products = styleProducts.get(style);
  if (!products) {
    const res = await searchStockxProducts(String(a.styleCode), { includeVariants: true }).catch(() => null);
    products = (res?.data ?? []).filter((p: any) => normStyle(p?.sku ?? p?.style_id ?? p?.styleId) === style);
    styleProducts.set(style, products);
  }
  const exact = products[0];
  const slug = productSlug(exact);
  if (!slug) return null;
  const byBarcode = (Array.isArray(exact?.variants) ? exact.variants : []).find((x: any) => kickdbVariantMatchesGtin(x, a.gtin));
  if (byBarcode) {
    const sizes = pickPersistedKickdbSizes(byBarcode);
    return { slug, via: "stockx", sizeEu: sizes.sizeEu, sizeUs: sizes.sizeUs };
  }
  return { slug, via: "stockx-style", sizeEu: null, sizeUs: null };
}

/** The pair's EU size: StockX's own for this barcode, else the shelf label (never a conversion). */
function sizeFor(a: MissingArticle, hit: StockxHit | null): { eu: string | null; us: string | null } {
  const fromHit = hit?.sizeEu ? euSizeOf({ sizeEu: hit.sizeEu, sizeLabel: null }) : null;
  return { eu: fromHit ?? euSizeOf(a), us: hit?.sizeUs ?? usSizeOf(a) };
}

/** Our barcode on the variant of this size; never taken from another pair of the shelf. */
async function attachToSize(
  a: MissingArticle,
  productId: string,
  size: { eu: string | null; us: string | null },
  shelfKeys: Set<string>,
  dry: boolean
): Promise<{ ok: true; variantId: string; detail: string } | { ok: false; needsData: boolean; detail: string }> {
  const variants = await productVariants(productId);
  let picked = pickVariantBySize(variants, size.eu, size.us);
  let detail = "";
  if (!picked) {
    if (!size.eu) return { ok: false, needsData: true, detail: `pointure inconnue (« ${a.sizeLabel ?? "?"} ») : aucune taille de la page ne correspond` };
    if (dry) return { ok: true, variantId: "dry-run", detail: `taille EU ${size.eu} à ajouter` };
    try {
      const made = await ensureManualSizeVariant({ productId, sizeTitle: size.eu, gtin: a.gtin, manualSellPrice: a.priceChf });
      picked = { variantId: made.variantId, title: made.sizeTitle, sku: null, barcode: null, price: String(made.price), inventoryItemId: made.inventoryItemId };
      detail = `taille EU ${size.eu} ajoutée à ${made.price.toFixed(2)} CHF`;
    } catch (err) {
      if (isManualPriceRequiredError(err)) return { ok: false, needsData: true, detail: `taille EU ${size.eu} absente et aucun prix (StockX ni déposant)` };
      throw err;
    }
  }
  const held = String(picked.barcode ?? "").replace(/\D/g, "").replace(/^0+/, "");
  if (held && held !== a.gtinKey && shelfKeys.has(held)) {
    return { ok: false, needsData: false, detail: `la taille ${picked.title} porte déjà le code-barres d'une autre paire de l'entrepôt (${picked.barcode})` };
  }
  if (!dry) await assignGtinToVariantExclusive({ gtin: a.gtin, chosenVariantId: picked.variantId });
  return { ok: true, variantId: picked.variantId, detail: detail || `code-barres posé sur la taille ${picked.title}` };
}

async function createFromData(group: MissingArticle[], dry: boolean): Promise<ArticleOutcome[]> {
  const out: ArticleOutcome[] = [];
  const head = group[0]!;
  // Search thumbnails (SerpAPI, Google « tbn », 92 px) look blurred on a page: only real pictures count.
  let pictures = [head.imageUrl, ...group.flatMap((g) => [g.imageUrl, ...g.enrichImages])].filter(
    (u): u is string => !!u && !isThumbnailUrl(u) && !isMarketplaceImage(u)
  );
  // Shelf names come from online listings ("… - BRICKshop LEGO 4090…", "Happy Plugs. Varenummer"): cleaned, and a
  // name that is only a company does not title a page.
  const usable = (n: string | null | undefined, b: string | null | undefined) => {
    const c = cleanOnlineName(n);
    return c && !isJunkName(c, b) ? c : "";
  };
  const headName = usable(head.name, head.brand);
  let enrichName: string | null = null;
  let enrichBrand: string | null = null;
  if (pictures.length < 2 || !headName) {
    // More pictures (and a brand) for this barcode: the shop, Google by barcode, Google Images by exact model.
    const found = await enrichBarcode({ gtin: head.gtin, name: headName || head.name || null, brand: head.brand, styleCode: head.styleCode }).catch(() => null);
    if (found) {
      pictures = [...pictures, ...found.images.filter((u) => !isThumbnailUrl(u) && !isMarketplaceImage(u))];
      enrichName = found.name;
      enrichBrand = found.brand;
    }
  }
  const filled = group.map((g) => {
    const brand = g.brand ?? enrichBrand;
    return { ...g, name: usable(g.name, brand) || usable(enrichName, brand) || "", brand };
  });
  const { listing, left } = buildDataListing(filled, pictures);
  for (const l of left) out.push({ gtin: l.a.gtin, name: l.a.name, status: "NEEDS_DATA", via: "data", detail: l.why });
  if (!listing) return out;
  if (dry) {
    for (const v of listing.variants) {
      out.push({ gtin: v.gtin, name: listing.title, status: "DONE", via: "data", detail: `[essai] page « ${listing.title} » (${listing.productType}, ${listing.variants.length} variante(s), ${listing.images.length} photo(s)) à ${v.price.toFixed(2)} CHF` });
    }
    return out;
  }
  // Never Shopify's lone "Default Title" variant: such a page has no buy button on the shop (see SIZE_OPTION_NAME).
  const optionName = listing.optionName ?? SIZE_OPTION_NAME;
  const input: Record<string, unknown> = {
    title: listing.title,
    handle: listing.handle,
    vendor: listing.vendor,
    productType: listing.productType,
    ...(listing.categoryId ? { category: listing.categoryId } : {}),
    descriptionHtml: listing.descriptionHtml,
    tags: listing.tags,
    status: "ACTIVE",
    seo: { title: listing.seoTitle, description: listing.seoDescription },
    metafields: listing.metafields,
    productOptions: [{ name: optionName, position: 1, values: listing.variants.map((v) => ({ name: v.option ?? NO_SIZE_VALUE })) }],
    variants: listing.variants.map((v) => ({
      optionValues: [{ optionName, name: v.option ?? NO_SIZE_VALUE }],
      price: v.price.toFixed(2),
      barcode: standardGtin(v.gtin) || v.gtin,
      inventoryPolicy: "DENY",
      inventoryItem: { sku: v.sku, tracked: true },
    })),
    files: listing.images.map((img) => ({ originalSource: img.url, alt: img.alt, contentType: "IMAGE" })),
  };
  let res = await shopifyGraphQL<{ productSet: { product: { id: string; variants: { nodes: { id: string; barcode: string | null }[] } } | null; userErrors: { message: string }[] } }>(PRODUCT_SET, { input });
  let errors = [...(res.errors ?? []).map((e) => e.message), ...(res.data?.productSet?.userErrors ?? []).map((e) => e.message)];
  if (errors.some((m) => /handle/i.test(m))) {
    // Same title already used by another page: the barcode makes the address unique.
    res = await shopifyGraphQL(PRODUCT_SET, { input: { ...input, handle: `${listing.handle}-${head.gtinKey.slice(-6)}` } });
    errors = [...(res.errors ?? []).map((e) => e.message), ...(res.data?.productSet?.userErrors ?? []).map((e) => e.message)];
  }
  const product = res.data?.productSet?.product;
  if (errors.length || !product) {
    for (const v of listing.variants) out.push({ gtin: v.gtin, name: listing.title, status: "FAILED", via: "data", detail: `Shopify a refusé la page : ${errors.join("; ").slice(0, 300) || "aucune réponse"}` });
    return out;
  }
  await publishToSalesChannels(product.id).catch(() => undefined);
  const byBarcode = new Map(product.variants.nodes.map((n) => [String(n.barcode ?? "").replace(/^0+/, ""), n.id]));
  for (const v of listing.variants) {
    out.push({
      gtin: v.gtin,
      name: listing.title,
      status: "DONE",
      via: "data",
      productId: product.id,
      variantId: byBarcode.get(v.gtinKey) ?? null,
      detail: `page créée « ${listing.title} » (${listing.productType}, ${listing.images.length} photo(s)) à ${v.price.toFixed(2)} CHF`,
    });
  }
  return out;
}

/** "ner:DD1503-801-38.5" → "DD1503801" (reference without size, partner prefix, separators). */
export function skuReference(sku: string | null | undefined): string {
  const raw = String(sku ?? "").replace(/^[a-z]{2,5}:/i, "").trim();
  const noSize = raw.replace(/-[^-]+$/, "");
  return noSize.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function settleAmbiguous(
  a: MissingArticle,
  holders: Array<{ variantId: string; productId: string; sku: string | null }>,
  dry: boolean,
): Promise<ArticleOutcome> {
  const ref = String(a.styleCode ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const products = new Set(holders.filter((h) => ref && skuReference(h.sku).includes(ref)).map((h) => h.productId));
  const chosen = products.size === 1 ? holders.find((h) => products.has(h.productId)) ?? null : null;
  if (!chosen) {
    return { gtin: a.gtin, name: a.name, status: "NEEDS_DATA", via: "already", detail: `code-barres sur ${holders.length} pages, aucune ne porte la référence de la boîte (${a.styleCode ?? "?"}) : à trancher` };
  }
  if (!dry) await assignGtinToVariantExclusive({ gtin: a.gtin, chosenVariantId: chosen.variantId });
  return {
    gtin: a.gtin, name: a.name, status: "DONE", via: "already", productId: chosen.productId, variantId: chosen.variantId,
    detail: `${dry ? "[essai] " : ""}code-barres gardé sur ${chosen.sku ?? chosen.variantId}, retiré des ${holders.length - 1} autre(s) page(s)`,
  };
}

async function processGroup(group: MissingArticle[], shelfKeys: Set<string>, dry: boolean, styleProducts: Map<string, any[]>): Promise<ArticleOutcome[]> {
  const out: ArticleOutcome[] = [];
  const pending: MissingArticle[] = [];
  for (const a of group) {
    const found = await findShopifyVariantByGtin(a.gtin).catch(() => null);
    if (found?.match && !found.ambiguous) {
      out.push({ gtin: a.gtin, name: a.name, status: "DONE", via: "already", productId: found.match.productId, variantId: found.match.variantId, detail: "déjà sur Shopify" });
    } else if (found?.ambiguous) {
      // Already on several pages: never a new one. The box decides: the page whose reference is the box's keeps the
      // barcode, the others lose it (one barcode = one size on one page, owner 2026-12-22).
      out.push(await settleAmbiguous(a, found.rawMatches, dry));
    } else pending.push(a);
  }
  if (!pending.length) return out;

  // 2. StockX.
  const hits = new Map<string, StockxHit | null>();
  let slug: string | null = null;
  for (const a of pending) {
    const hit = await findOnStockx(a, styleProducts);
    hits.set(a.gtinKey, hit);
    slug = slug ?? hit?.slug ?? null;
  }
  const head = pending[0]!;
  if (slug) {
    let productId = (await findExistingShopifyProductForCatalogIdentifier({ slug, styleSku: head.styleCode }).catch(() => null))?.productId ?? null;
    if (productId && !(await pageIsFor(productId, { slug, styleCode: head.styleCode }))) productId = null;
    let made = "";
    if (!productId) {
      if (dry) {
        for (const a of pending) {
          const size = sizeFor(a, hits.get(a.gtinKey) ?? null);
          out.push({ gtin: a.gtin, name: a.name, status: "DONE", via: hits.get(a.gtinKey)?.via ?? "stockx-style", slug, detail: `[essai] page StockX ${slug} à créer, taille ${size.eu ?? size.us ?? "?"}` });
        }
        return out;
      }
      const created = await createProductFullFlow(slug, { physicalGtin: head.gtin });
      if (!created.ok || !created.productId) {
        for (const a of pending) out.push({ gtin: a.gtin, name: a.name, status: "FAILED", via: "stockx", slug, detail: `pipeline StockX : ${created.error ?? "échec"}` });
        return out;
      }
      productId = created.productId;
      made = created.action === "create" ? "page StockX créée, " : "page StockX complétée, ";
    }
    for (const a of pending) {
      const hit = hits.get(a.gtinKey) ?? null;
      try {
        const r = await attachToSize(a, productId, sizeFor(a, hit), shelfKeys, dry);
        if (r.ok) out.push({ gtin: a.gtin, name: a.name, status: "DONE", via: hit?.via ?? "stockx-style", slug, productId, variantId: r.variantId, detail: `${dry ? "[essai] " : ""}${made}${r.detail}` });
        else out.push({ gtin: a.gtin, name: a.name, status: r.needsData ? "NEEDS_DATA" : "FAILED", via: hit?.via ?? "stockx-style", slug, productId, detail: r.detail });
      } catch (err) {
        out.push({ gtin: a.gtin, name: a.name, status: "FAILED", via: "stockx", slug, productId, detail: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      }
    }
    return out;
  }

  // 3. A page of the same style already on Shopify (made by hand, or an earlier run): the shoe size goes on it.
  const kind = kindOf({ name: head.name, brand: head.brand, sizeLabel: head.sizeLabel });
  const style = String(head.styleCode ?? "").trim();
  if (kind === "shoes" && normStyle(style).length >= 5) {
    const productId = await findShopifyProductIdByStyleSku(style.toUpperCase()).catch(() => null);
    if (productId) {
      for (const a of pending) {
        try {
          const r = await attachToSize(a, productId, sizeFor(a, null), shelfKeys, dry);
          if (r.ok) out.push({ gtin: a.gtin, name: a.name, status: "DONE", via: "existing", productId, variantId: r.variantId, detail: `${dry ? "[essai] " : ""}page existante : ${r.detail}` });
          else out.push({ gtin: a.gtin, name: a.name, status: r.needsData ? "NEEDS_DATA" : "FAILED", via: "existing", productId, detail: r.detail });
        } catch (err) {
          out.push({ gtin: a.gtin, name: a.name, status: "FAILED", via: "existing", productId, detail: err instanceof Error ? err.message.slice(0, 300) : String(err) });
        }
      }
      return out;
    }
  }

  // 4. A whole page from our data.
  try {
    out.push(...(await createFromData(pending, dry)));
  } catch (err) {
    for (const a of pending) out.push({ gtin: a.gtin, name: a.name, status: "FAILED", via: "data", detail: err instanceof Error ? err.message.slice(0, 300) : String(err) });
  }
  return out;
}

export async function runCreateMissing(deps: {
  q: Query;
  exec: Exec;
  mode?: CreateMode;
  /** Models (pages) per run: the StockX pipeline takes one to three minutes each. */
  maxGroups?: number;
  onlyGtins?: string[];
  /** Ignore the retry delays (a manual run). */
  force?: boolean;
  now?: () => number;
}): Promise<CreateMissingReport> {
  const now = deps.now ?? Date.now;
  const started = now();
  const mode = deps.mode ?? createMissingMode();
  const report: CreateMissingReport = { mode, missing: 0, due: 0, groupsTried: 0, outcomes: [], ms: 0 };
  const done = () => ({ ...report, ms: now() - started });
  if (mode === "off") return { ...done(), skipped: "switch off" };
  const hasState = await tableExists(deps.q, "WarehouseShopifyCreation");
  if (!hasState && mode === "live") return { ...done(), skipped: "table WarehouseShopifyCreation absent: run the migration" };

  if (hasState && mode === "live") await deps.exec(PRICED_SINCE_SQL, []);

  // A dry run works before the migration: no retry state, nothing recorded.
  const rows = await deps.q<any>(hasState ? MISSING_SQL : MISSING_SQL.replace(/LEFT JOIN "WarehouseShopifyCreation"[^\n]*\n/, "").replace(/s\."status" AS "createStatus", s\."attempts" AS "createAttempts", s\."lastTriedAt"::text AS "createLastTriedAt"/, 'NULL AS "createStatus", NULL AS "createAttempts", NULL AS "createLastTriedAt"'));
  const shelf = await deps.q<{ gtinKey: string }>(`SELECT "gtinKey" FROM "WarehouseChannelStock"`).catch(() => []);
  const shelfKeys = new Set(shelf.map((r) => String(r.gtinKey)));
  const offSite: Array<{ gtinKey: string; gtin: string; name: string; why: string }> = [];
  const only = deps.onlyGtins?.length ? new Set(deps.onlyGtins.map((g) => g.replace(/\D/g, "").replace(/^0+/, ""))) : null;

  // Taken off the site by hand before it ever had a page: none is made for it.
  const removed = await loadBlockedKeys(deps.q, "SHOPIFY");

  const articles: MissingArticle[] = [];
  for (const r of rows) {
    if (removed.has(String(r.gtinKey))) continue;
    report.missing += 1;
    if (only && !only.has(String(r.gtinKey))) continue;
    const state = r.createStatus ? { status: String(r.createStatus), attempts: Number(r.createAttempts ?? 0), lastTriedAt: r.createLastTriedAt ?? null } : null;
    const scope = siteScope({ name: String(r.name ?? ""), brand: r.brand ?? null, enrichName: r.enrichName ?? null, sizeLabel: r.sizeLabel ?? null });
    if (!scope.ok) {
      // Recorded once; the gate runs again every pass, so a wider rule later picks the barcode up by itself.
      if (state?.status !== "OFF_SITE") offSite.push({ gtinKey: String(r.gtinKey), gtin: String(r.gtin), name: String(r.name ?? ""), why: scope.why });
      report.offSite = (report.offSite ?? 0) + 1;
      continue;
    }
    if (!deps.force && !creationDue(state, now())) continue;
    if (deps.force && state?.status === "DONE") continue;
    articles.push({
      gtinKey: String(r.gtinKey),
      gtin: String(r.gtin),
      name: String(r.name ?? "").trim(),
      brand: r.brand ?? null,
      styleCode: r.styleCode ?? null,
      colorway: r.colorway ?? null,
      sizeLabel: r.sizeLabel ?? null,
      sizeEu: r.sizeEu ?? null,
      sizeUs: r.sizeUs ?? null,
      imageUrl: r.imageUrl ?? null,
      kickdbVariantId: r.kickdbVariantId ?? null,
      qty: Number(r.qty),
      priceChf: r.priceChf == null ? null : Number(r.priceChf),
      owner: r.owner ?? null,
      enrichName: r.enrichName ?? null,
      enrichBrand: r.enrichBrand ?? null,
      enrichImages: images(r.enrichImages),
    });
  }
  report.due = articles.length;
  for (const o of offSite) {
    report.outcomes.push({ gtin: o.gtin, name: o.name, status: "OFF_SITE", via: null, detail: `hors site (${o.why}) : vendu sur Galaxus seulement` });
    if (mode === "live") await deps.exec(RECORD_SQL, [o.gtinKey, o.gtin, "OFF_SITE", null, null, null, null, `hors site (${o.why})`]);
  }

  const groups = new Map<string, MissingArticle[]>();
  for (const a of articles) {
    const k = groupKeyOf(a);
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  const styleProducts = new Map<string, any[]>();
  const dry = mode === "dry";
  for (const group of [...groups.values()].slice(0, deps.maxGroups ?? 3)) {
    report.groupsTried += 1;
    let outcomes: ArticleOutcome[];
    try {
      outcomes = await processGroup(group, shelfKeys, dry, styleProducts);
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 300) : String(err);
      outcomes = group.map((a) => ({ gtin: a.gtin, name: a.name, status: "FAILED" as const, via: null, detail: message }));
    }
    report.outcomes.push(...outcomes);
    if (dry) continue;
    for (const o of outcomes) {
      const a = group.find((g) => g.gtin === o.gtin);
      if (!a) continue;
      await deps.exec(RECORD_SQL, [a.gtinKey, a.gtin, o.status, o.via, o.slug ?? null, o.productId ?? null, o.variantId ?? null, o.detail.slice(0, 1000)]);
      if (o.status === "DONE") await deps.exec(RERESOLVE_SQL, [a.gtinKey]);
    }
  }
  if (!dry) {
    const failed = report.outcomes.filter((o) => o.status === "FAILED");
    await deps
      .exec(HEARTBEAT_SQL, [failed.length && failed.length === report.outcomes.length ? `every creation failed: ${failed[0]?.detail ?? "?"}` : null, JSON.stringify(done())])
      .catch(() => undefined);
  }
  return done();
}

/** Logged line per run (the worker log is what Théo's agents read). */
export function summarizeCreateReport(r: CreateMissingReport): Record<string, unknown> {
  const count = (s: ArticleOutcome["status"]) => r.outcomes.filter((o) => o.status === s).length;
  return {
    mode: r.mode,
    ms: r.ms,
    missing: r.missing,
    due: r.due,
    groups: r.groupsTried,
    done: count("DONE"),
    needsData: count("NEEDS_DATA"),
    failed: count("FAILED"),
    ...(r.offSite ? { offSite: r.offSite } : {}),
    ...(r.outcomes.length ? { sample: r.outcomes.slice(0, 6).map((o) => `${o.gtin} ${o.status} ${o.via ?? ""}: ${o.detail.slice(0, 120)}`) } : {}),
  };
}

