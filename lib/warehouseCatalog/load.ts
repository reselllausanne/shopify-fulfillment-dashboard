import { pickGalaxusProductImageList } from "@/galaxus/exports/productImages";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import { gtinForms, loadWarehouseUnits, type Query } from "@/lib/warehouseChannelStock/load";
import type { SellablePolicy } from "@/lib/warehouseChannelStock/config";
import { unitSkipReason } from "@/lib/warehouseChannelStock/plan";
import type { ArticleFacts, EnrichmentFacts, KickdbFacts, MirrorFacts, PriorStatus, SiblingRow } from "./plan";

/** SELECT only. The reads behind one warehouse → Galaxus catalogue pass (lib/warehouseCatalog/bridge.ts). */

const CHUNK = 400;

async function chunked<T>(values: string[], read: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += CHUNK) out.push(...(await read(values.slice(i, i + CHUNK))));
  return out;
}

const ARTICLES_SQL = `
  SELECT i."id" AS "itemId", i."gtin", i."name", i."brand", i."styleCode", i."colorway", i."sizeLabel", i."sizeEu",
         i."imageUrl", i."productFamily", i."kickdbVariantId",
         u."ownerKind", p."key" AS "partnerKey", coalesce(p."active", true) AS "partnerActive"
  FROM "WarehouseUnit" u
  JOIN "WarehouseItem" i ON i."id" = u."itemId"
  LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
  WHERE u."presence" = 'PRESENT'`;

const ownerOf = (r: { ownerKind: string; partnerKey: string | null }) =>
  r.ownerKind === "OWN" ? "OWN" : String(r.partnerKey ?? r.ownerKind ?? "?").toUpperCase();

/**
 * Every barcode on the shelf, ALL present pairs counted (also those of a deactivated depositor, which the mirror does
 * not even read), with why each pair is or is not offered.
 */
export async function loadArticles(q: Query, policy: SellablePolicy): Promise<ArticleFacts[]> {
  const rows = await q<any>(ARTICLES_SQL);
  const units = await loadWarehouseUnits(q);
  const skipByItem = new Map<string, Record<string, number>>();
  for (const u of units) {
    const why = unitSkipReason(u, policy);
    if (!why) continue;
    const m = skipByItem.get(u.itemId) ?? {};
    m[why] = (m[why] ?? 0) + 1;
    skipByItem.set(u.itemId, m);
  }
  const byKey = new Map<string, ArticleFacts & { itemIds: Set<string> }>();
  for (const r of rows) {
    const key = gtinKey(r.gtin) ?? "";
    const k = key || `item:${r.itemId}`;
    let a = byKey.get(k);
    if (!a) {
      a = {
        // An article without barcode still gets its status line (« sans code-barres »), keyed by the article.
        gtinKey: k,
        gtin: String(r.gtin ?? ""),
        name: String(r.name ?? ""),
        brand: r.brand ?? null,
        styleCode: r.styleCode ?? null,
        colorway: r.colorway ?? null,
        sizeLabel: r.sizeLabel ?? null,
        sizeEu: r.sizeEu ?? null,
        imageUrl: r.imageUrl ?? null,
        productFamily: r.productFamily ?? null,
        kickdbVariantId: r.kickdbVariantId ?? null,
        pairs: 0,
        owners: [],
        skipReasons: {},
        itemIds: new Set(),
      };
      byKey.set(k, a);
    }
    a.pairs += 1;
    const owner = ownerOf(r);
    if (!a.owners.includes(owner)) a.owners.push(owner);
    if (r.ownerKind === "PARTNER" && r.partnerActive === false) a.skipReasons.PARTNER_INACTIVE = (a.skipReasons.PARTNER_INACTIVE ?? 0) + 1;
    a.imageUrl = a.imageUrl ?? r.imageUrl ?? null;
    a.brand = a.brand ?? r.brand ?? null;
    a.kickdbVariantId = a.kickdbVariantId ?? r.kickdbVariantId ?? null;
    if (!a.itemIds.has(String(r.itemId))) {
      a.itemIds.add(String(r.itemId));
      for (const [why, n] of Object.entries(skipByItem.get(String(r.itemId)) ?? {})) a.skipReasons[why] = (a.skipReasons[why] ?? 0) + n;
    }
  }
  return [...byKey.values()].map(({ itemIds: _ids, ...a }) => a);
}

export async function loadMirror(q: Query): Promise<Map<string, NonNullable<MirrorFacts>>> {
  const rows = await q<any>(`SELECT "gtinKey", "qty", "onHand", "priceChf"::float8 AS "priceChf" FROM "WarehouseChannelStock"`);
  return new Map(rows.map((r) => [String(r.gtinKey), { qty: Number(r.qty) || 0, onHand: Number(r.onHand) || 0, priceChf: r.priceChf == null ? null : Number(r.priceChf) }]));
}

const SIBLINGS_SQL = `
  SELECT sv."supplierVariantId", coalesce(m."providerKey", sv."providerKey") AS "providerKey", m."supplierKey", m."gtin" AS "mappingGtin",
         m."status" AS "mappingStatus", sv."gtin" AS "svGtin", sv."price"::float8 AS "price", sv."stock", sv."supplierBrand" AS "brand",
         sv."supplierProductName" AS "name", sv."supplierProductType" AS "productType", sv."supplierColorway" AS "colorway",
         sv."supplierGender" AS "gender", sv."sizeRaw", sv."images", sv."sourceImageUrl", sv."hostedImageUrl", sv."imageSyncStatus"
  FROM (
    SELECT "supplierVariantId" FROM "SupplierVariant" WHERE "gtin" = ANY($1::text[])
    UNION
    SELECT "supplierVariantId" FROM "VariantMapping" WHERE "gtin" = ANY($1::text[])
  ) ids
  JOIN "SupplierVariant" sv ON sv."supplierVariantId" = ids."supplierVariantId"
  LEFT JOIN "VariantMapping" m ON m."supplierVariantId" = sv."supplierVariantId"`;
// The two barcode lookups stay separate (UNION): an OR across the join makes Postgres scan every catalogue row and the
// pass hits the statement timeout on prod.

/** Every catalogue row of these barcodes (any spelling), and whether each is in the product / price / stock files. */
export async function loadSiblings(q: Query, gtinKeys: string[]): Promise<Map<string, SiblingRow[]>> {
  const forms = gtinForms(gtinKeys);
  const raw = await chunked(forms, (part) => q<any>(SIBLINGS_SQL, [part]));
  const keys = [...new Set(raw.map((r) => String(r.providerKey ?? "")).filter(Boolean))];
  const inMaster = new Set((await chunked(keys, (part) => q<any>(`SELECT "providerKey" FROM "GalaxusFeedMasterSnapshot" WHERE "providerKey" = ANY($1::text[])`, [part]))).map((r) => String(r.providerKey)));
  const inOffer = new Set((await chunked(keys, (part) => q<any>(`SELECT "providerKey" FROM "GalaxusFeedOfferSnapshot" WHERE "providerKey" = ANY($1::text[])`, [part]))).map((r) => String(r.providerKey)));
  const stock = new Map(
    (await chunked(keys, (part) => q<any>(`SELECT "providerKey", "rowJson"->>'QuantityOnStock' AS q FROM "GalaxusFeedStockSnapshot" WHERE "providerKey" = ANY($1::text[])`, [part]))).map((r) => [String(r.providerKey), Number(r.q)])
  );
  // Units Galaxus customers bought under each key: a key Galaxus has sold under is one it activated.
  const sold = new Map(
    (await chunked(keys, (part) => q<any>(`SELECT "providerKey", SUM("quantity")::int AS n FROM "GalaxusOrderLine" WHERE "providerKey" = ANY($1::text[]) GROUP BY 1`, [part]))).map((r) => [String(r.providerKey), Number(r.n) || 0])
  );
  // Keys Galaxus received in a price/stock file before (one listing state per key and channel): it has their record.
  const known = new Set(
    (await chunked(keys, (part) => q<any>(`SELECT "providerKey" FROM "ChannelListingState" WHERE "channel" = 'GALAXUS' AND "providerKey" = ANY($1::text[])`, [part]))).map((r) => String(r.providerKey))
  );
  const out = new Map<string, SiblingRow[]>();
  const seen = new Set<string>();
  for (const r of raw) {
    const id = String(r.supplierVariantId);
    if (seen.has(id)) continue;
    seen.add(id);
    const key = gtinKey(r.mappingGtin ?? r.svGtin);
    if (!key) continue;
    const pk = r.providerKey ? String(r.providerKey) : null;
    const row: SiblingRow = {
      supplierVariantId: id,
      providerKey: pk,
      supplierKey: r.supplierKey ?? null,
      mappingGtin: r.mappingGtin ?? null,
      mappingStatus: r.mappingStatus ?? null,
      price: r.price == null ? null : Number(r.price),
      stock: Number(r.stock) || 0,
      brand: r.brand ?? null,
      name: r.name ?? null,
      productType: r.productType ?? null,
      colorway: r.colorway ?? null,
      gender: r.gender ?? null,
      sizeRaw: r.sizeRaw ?? null,
      images: pickGalaxusProductImageList({ images: r.images, sourceImageUrl: r.sourceImageUrl, hostedImageUrl: r.hostedImageUrl, imageSyncStatus: r.imageSyncStatus }),
      rawImages: Array.isArray(r.images) ? r.images.filter((u: unknown) => typeof u === "string") : [],
      inMaster: pk ? inMaster.has(pk) : false,
      inOffer: pk ? inOffer.has(pk) : false,
      stockQty: pk && stock.has(pk) ? stock.get(pk)! : null,
      galaxusSold: pk ? (sold.get(pk) ?? 0) : 0,
      galaxusKnown: pk ? known.has(pk) : false,
    };
    out.set(key, [...(out.get(key) ?? []), row]);
  }
  return out;
}

/** Pictures a KickDB product JSON carries (main image, gallery, 360 first frame), in order. */
export function kickdbImages(imageUrl: string | null, raw: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const u = typeof v === "string" ? v : v && typeof v === "object" ? (v as any).url ?? (v as any).src ?? null : null;
    if (u && /^https?:\/\//i.test(String(u))) out.push(String(u));
  };
  push(imageUrl);
  for (const k of ["image", "imageUrl", "thumbnail"]) push(raw?.[k]);
  for (const k of ["gallery", "images", "gallery_360", "media"]) if (Array.isArray(raw?.[k])) raw[k].slice(0, 8).forEach(push);
  return out;
}

/** KickDB facts per barcode: by the article's own KickDB variant, else by the barcode on KickDB variants. */
export async function loadKickdb(q: Query, articles: ArticleFacts[]): Promise<Map<string, NonNullable<KickdbFacts>>> {
  const ids = [...new Set(articles.map((a) => a.kickdbVariantId).filter((v): v is string => Boolean(v)))];
  const forms = gtinForms(articles.map((a) => a.gtin));
  const sql = `
    SELECT v."id", v."gtin", v."ean", p."brand", p."name", p."imageUrl", p."colorway", p."gender", p."rawJson"
    FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"`;
  const byId = await chunked(ids, (part) => q<any>(`${sql} WHERE v."id" = ANY($1::text[])`, [part]));
  const byGtin = await chunked(forms, (part) => q<any>(`${sql} WHERE v."gtin" = ANY($1::text[]) OR v."ean" = ANY($1::text[])`, [part]));
  const facts = (r: any): NonNullable<KickdbFacts> => ({
    kickdbVariantId: String(r.id),
    brand: r.brand ?? null,
    name: r.name ?? null,
    images: kickdbImages(r.imageUrl ?? null, r.rawJson),
    colorway: r.colorway ?? null,
    gender: r.gender ?? null,
  });
  const idMap = new Map(byId.map((r) => [String(r.id), r]));
  const gtinMap = new Map<string, any>();
  for (const r of byGtin) for (const g of [r.gtin, r.ean]) if (gtinKey(g) && !gtinMap.has(gtinKey(g)!)) gtinMap.set(gtinKey(g)!, r);
  const out = new Map<string, NonNullable<KickdbFacts>>();
  for (const a of articles) {
    const r = (a.kickdbVariantId && idMap.get(a.kickdbVariantId)) || gtinMap.get(a.gtinKey);
    if (r) out.set(a.gtinKey, facts(r));
  }
  return out;
}

export async function loadEnrichments(q: Query): Promise<Map<string, NonNullable<EnrichmentFacts>>> {
  const rows = await q<any>(`SELECT "gtinKey", "status", "brand", "name", "images", "sources", "lastTriedAt" FROM "WarehouseCatalogEnrichment"`);
  return new Map(
    rows.map((r) => {
      const blob = r.images && typeof r.images === "object" ? r.images : {};
      const images = Array.isArray(blob) ? blob : Array.isArray(blob.urls) ? blob.urls : [];
      const shopPrice = Number(blob.shopPriceChf);
      return [
        String(r.gtinKey),
        {
          status: String(r.status),
          brand: r.brand ?? null,
          name: r.name ?? null,
          images: images.map(String),
          shopPriceChf: Number.isFinite(shopPrice) && shopPrice > 0 ? shopPrice : null,
          lastTriedAt: r.lastTriedAt ? new Date(r.lastTriedAt) : null,
        },
      ];
    })
  );
}

export async function loadPriorStatus(q: Query): Promise<Map<string, NonNullable<PriorStatus> & { stateSince: Date | null }>> {
  const rows = await q<any>(`SELECT "gtinKey", "state", "masterSeenAt", "productSentAt", "stateSince" FROM "WarehouseGalaxusStatus"`);
  return new Map(
    rows.map((r) => [
      String(r.gtinKey),
      {
        state: String(r.state),
        masterSeenAt: r.masterSeenAt ? new Date(r.masterSeenAt) : null,
        productSentAt: r.productSentAt ? new Date(r.productSentAt) : null,
        stateSince: r.stateSince ? new Date(r.stateSince) : null,
      },
    ])
  );
}

/** When the last product file Galaxus accepted was uploaded (GalaxusExportManifest, exportType master). */
export async function loadLastProductUpload(q: Query): Promise<Date | null> {
  const rows = await q<any>(`SELECT max("createdAt") AS at FROM "GalaxusExportManifest" WHERE "exportType" = 'master' AND "uploadStatus" = 'uploaded'`);
  return rows[0]?.at ? new Date(rows[0].at) : null;
}
