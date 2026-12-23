import { isWarehouseSupplier } from "@/galaxus/exports/warehouseSupplier";
import { loadCatalogPrices } from "@/lib/warehouseChannelStock/catalogPrice";
import { mirrorSellablePolicy } from "@/lib/warehouseChannelStock/config";
import { tableExists, type Query } from "@/lib/warehouseChannelStock/load";
import { ENRICH_REFRESH_MS, ENRICH_RETRY_MS, PRODUCT_UPLOAD_MARGIN_MS, enrichPerPass, masterPatchMinutes, warehouseGalaxusCatalogMode, type CatalogMode } from "./config";
import type { EnrichInput, EnrichResult } from "./enrich";
import { loadArticles, loadEnrichments, loadKickdb, loadLastProductUpload, loadMirror, loadPriorStatus, loadSiblings } from "./load";
import { decideWarehouseCatalog, type Decision, type EnrichmentFacts, type GalaxusState, type SiblingRow, type WhsRow } from "./plan";

/**
 * One pass of warehouse stock → Galaxus catalogue (every few minutes, from the warehouse mirror loop):
 *   1. every barcode on the shelf gets a decision (lib/warehouseCatalog/plan.ts) and a status line a person reads;
 *   2. what is missing (pictures, brand, name, price) is looked up online, a few barcodes per pass;
 *   3. « live »: our catalogue rows (SupplierVariant whs:<gtin> + VariantMapping, ProviderKey WHS_<gtin>) are written,
 *      the product file snapshot is patched for them, and their stock/price lines are pushed once Galaxus has the
 *      product (WarehouseGalaxusStatus.productSentAt, set after the next product-file upload).
 * A row no longer needed (sold out, another offer took the barcode back) is set to stock 0, never deleted.
 */

export type Exec = (sql: string, params?: unknown[]) => Promise<unknown>;

export type CatalogDeps = {
  q: Query;
  exec: Exec;
  env?: Record<string, string | undefined>;
  now?: Date;
  enrich?: (input: EnrichInput) => Promise<EnrichResult>;
  /** Re-run the product-file snapshot for these WHS_ keys (scoped rebuild). */
  patchMaster?: (providerKeys: string[]) => Promise<void>;
  /** Patch the stock/price snapshot for these keys and ask Galaxus for a stock + price run. */
  push?: (providerKeys: string[]) => Promise<void>;
};

export type CatalogReport = {
  mode: CatalogMode;
  ms: number;
  skipped?: string;
  barcodes: number;
  pairs: number;
  byState: Record<GalaxusState, { barcodes: number; pairs: number }>;
  enriched: number;
  rowsWritten: number;
  rowsZeroed: number;
  masterPatched: number;
  pushed: number;
  errors: string[];
};

const STATES: GalaxusState[] = ["LIVE", "WAITING", "NOT_SELLABLE", "BLOCKED", "MISSING_DATA"];

const UPSERT_SV_SQL = `
  INSERT INTO "SupplierVariant" ("id", "supplierVariantId", "supplierSku", "providerKey", "gtin", "price", "stock", "sizeRaw",
    "supplierBrand", "supplierProductName", "supplierProductType", "supplierColorway", "supplierGender", "images",
    "sourceImageUrl", "lastSyncAt", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, r."supplierVariantId", r."supplierSku", r."providerKey", r."gtin", r."price", r."stock", r."sizeRaw",
    r."brand", r."name", r."productType", r."colorway", r."gender", r."images", r."images"->>0,
    (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
  FROM jsonb_to_recordset($1::jsonb) AS r("supplierVariantId" text, "supplierSku" text, "providerKey" text, "gtin" text, "price" numeric,
    "stock" int, "sizeRaw" text, "brand" text, "name" text, "productType" text, "colorway" text, "gender" text, "images" jsonb)
  ON CONFLICT ("supplierVariantId") DO UPDATE SET
    "supplierSku" = excluded."supplierSku", "providerKey" = excluded."providerKey", "gtin" = excluded."gtin",
    "price" = excluded."price", "stock" = excluded."stock", "sizeRaw" = excluded."sizeRaw", "supplierBrand" = excluded."supplierBrand",
    "supplierProductName" = excluded."supplierProductName", "supplierProductType" = excluded."supplierProductType",
    "supplierColorway" = excluded."supplierColorway", "supplierGender" = excluded."supplierGender", "images" = excluded."images",
    "sourceImageUrl" = excluded."sourceImageUrl", "lastSyncAt" = excluded."lastSyncAt", "updatedAt" = excluded."updatedAt"`;

const UPSERT_VM_SQL = `
  INSERT INTO "VariantMapping" ("id", "supplierVariantId", "gtin", "providerKey", "supplierKey", "status", "kickdbVariantId", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, r."supplierVariantId", r."gtin", r."providerKey", 'whs', 'SUPPLIER_GTIN',
    (SELECT k."id" FROM "KickDBVariant" k WHERE k."id" = r."kickdbVariantId"), (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
  FROM jsonb_to_recordset($1::jsonb) AS r("supplierVariantId" text, "gtin" text, "providerKey" text, "kickdbVariantId" text)
  ON CONFLICT ("supplierVariantId") DO UPDATE SET
    "gtin" = excluded."gtin", "providerKey" = excluded."providerKey", "status" = 'SUPPLIER_GTIN',
    "kickdbVariantId" = coalesce(excluded."kickdbVariantId", "VariantMapping"."kickdbVariantId"), "updatedAt" = excluded."updatedAt"`;

const ZERO_SV_SQL = `
  UPDATE "SupplierVariant" SET "stock" = 0, "updatedAt" = (now() AT TIME ZONE 'UTC')
  WHERE "supplierVariantId" = ANY($1::text[]) AND "stock" <> 0`;

const UPSERT_STATUS_SQL = `
  INSERT INTO "WarehouseGalaxusStatus" ("gtinKey", "gtin", "name", "owners", "pairs", "sellableQty", "state", "reason", "detail",
    "liveKey", "whsKey", "masterSeenAt", "productSentAt", "stateSince", "checkedAt", "updatedAt")
  SELECT r."gtinKey", r."gtin", r."name", r."owners", r."pairs", r."sellableQty", r."state", r."reason", r."detail", r."liveKey",
    r."whsKey", r."masterSeenAt", r."productSentAt", r."stateSince", r."checkedAt", r."checkedAt"
  FROM jsonb_to_recordset($1::jsonb) AS r("gtinKey" text, "gtin" text, "name" text, "owners" text, "pairs" int, "sellableQty" int,
    "state" text, "reason" text, "detail" text, "liveKey" text, "whsKey" text, "masterSeenAt" timestamp, "productSentAt" timestamp,
    "stateSince" timestamp, "checkedAt" timestamp)
  ON CONFLICT ("gtinKey") DO UPDATE SET
    "gtin" = excluded."gtin", "name" = excluded."name", "owners" = excluded."owners", "pairs" = excluded."pairs",
    "sellableQty" = excluded."sellableQty", "state" = excluded."state", "reason" = excluded."reason", "detail" = excluded."detail",
    "liveKey" = excluded."liveKey", "whsKey" = excluded."whsKey", "masterSeenAt" = excluded."masterSeenAt",
    "productSentAt" = excluded."productSentAt", "stateSince" = excluded."stateSince", "checkedAt" = excluded."checkedAt",
    "updatedAt" = excluded."updatedAt"`;

const DELETE_GONE_STATUS_SQL = `DELETE FROM "WarehouseGalaxusStatus" WHERE NOT ("gtinKey" = ANY($1::text[]))`;

const UPSERT_ENRICH_SQL = `
  INSERT INTO "WarehouseCatalogEnrichment" ("gtinKey", "status", "brand", "name", "images", "sources", "attempts", "lastTriedAt", "error", "createdAt", "updatedAt")
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, 1, $7::timestamp, $8, $7::timestamp, $7::timestamp)
  ON CONFLICT ("gtinKey") DO UPDATE SET "status" = excluded."status", "brand" = excluded."brand", "name" = excluded."name",
    "images" = excluded."images", "sources" = excluded."sources", "attempts" = "WarehouseCatalogEnrichment"."attempts" + 1,
    "lastTriedAt" = excluded."lastTriedAt", "error" = excluded."error", "updatedAt" = excluded."updatedAt"`;

const HEARTBEAT_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('galaxus-catalog', (now() AT TIME ZONE 'UTC'), CASE WHEN $1::text IS NULL THEN (now() AT TIME ZONE 'UTC') END, $1, $2::jsonb, (now() AT TIME ZONE 'UTC'))
  ON CONFLICT ("id") DO UPDATE SET "lastRunAt" = excluded."lastRunAt",
    "lastOkAt" = coalesce(excluded."lastOkAt", "WarehouseChannelStockMeta"."lastOkAt"), "lastError" = excluded."lastError",
    "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

let lastMasterPatchAt = 0;
/** Test seam: forget when the product file was last patched. */
export function resetMasterPatchClock(): void {
  lastMasterPatchAt = 0;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString().replace("Z", "") : null);
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const money = (v: number | null | undefined) => (v == null ? null : Math.round(Number(v) * 100));

/** What of our row Galaxus' product file shows (name, brand, pictures, type, size…): a change needs a product patch. */
function productChanged(row: WhsRow, before: SiblingRow | null): boolean {
  if (!before) return true;
  return (
    before.name !== row.name ||
    before.brand !== row.brand ||
    (before.productType ?? null) !== row.productType ||
    (before.colorway ?? null) !== row.colorway ||
    (before.gender ?? null) !== row.gender ||
    (before.sizeRaw ?? null) !== row.sizeRaw ||
    !sameList(before.rawImages, row.images)
  );
}

/** What the stock and price files show of our row. */
function offerChanged(row: WhsRow, before: SiblingRow | null): boolean {
  return !before || before.stock !== row.stock || money(before.price) !== money(row.price);
}

function enrichmentDue(e: EnrichmentFacts | undefined, now: number): boolean {
  if (!e?.lastTriedAt) return true;
  const age = now - e.lastTriedAt.getTime();
  return e.status === "FOUND" ? age > ENRICH_REFRESH_MS : age > ENRICH_RETRY_MS;
}

export async function runWarehouseCatalogPass(deps: CatalogDeps): Promise<CatalogReport> {
  const started = Date.now();
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const mode = warehouseGalaxusCatalogMode(env);
  const byState = Object.fromEntries(STATES.map((s) => [s, { barcodes: 0, pairs: 0 }])) as CatalogReport["byState"];
  const report: CatalogReport = { mode, ms: 0, barcodes: 0, pairs: 0, byState, enriched: 0, rowsWritten: 0, rowsZeroed: 0, masterPatched: 0, pushed: 0, errors: [] };
  const done = () => ({ ...report, ms: Date.now() - started });
  if (mode === "off") return { ...done(), skipped: "off (WAREHOUSE_GALAXUS_CATALOG unset)" };
  for (const t of ["WarehouseGalaxusStatus", "WarehouseCatalogEnrichment", "WarehouseChannelStock", "WarehouseUnit"]) {
    if (!(await tableExists(deps.q, t))) return { ...done(), skipped: `table ${t} absent: run the migration` };
  }

  const articles = await loadArticles(deps.q, mirrorSellablePolicy(env));
  const keys = articles.map((a) => a.gtinKey).filter((k) => /^\d+$/.test(k));
  const [mirror, siblings, kickdb, enrichments, prior, lastUpload] = await Promise.all([
    loadMirror(deps.q),
    loadSiblings(deps.q, keys),
    loadKickdb(deps.q, articles),
    loadEnrichments(deps.q),
    loadPriorStatus(deps.q),
    loadLastProductUpload(deps.q),
  ]);
  let catalogPrices = new Map<string, number>();
  try {
    catalogPrices = await loadCatalogPrices(deps.q, articles.map((a) => a.gtin));
  } catch (e) {
    report.errors.push(`prix catalogue illisibles: ${e instanceof Error ? e.message : String(e)}`);
  }

  const decide = (a: (typeof articles)[number]) =>
    decideWarehouseCatalog({
      article: a,
      mirror: mirror.get(a.gtinKey) ?? null,
      siblings: siblings.get(a.gtinKey) ?? [],
      kickdb: kickdb.get(a.gtinKey) ?? null,
      enrichment: enrichments.get(a.gtinKey) ?? null,
      prior: prior.get(a.gtinKey) ?? null,
      catalogPriceChf: catalogPrices.get(a.gtinKey) ?? null,
      env,
    });
  const decisions = new Map<string, Decision>(articles.map((a) => [a.gtinKey, decide(a)]));

  // Online lookups for what is missing, a few barcodes per pass; their articles are decided again at once.
  if (deps.enrich) {
    const due = articles.filter((a) => decisions.get(a.gtinKey)?.needsEnrichment && enrichmentDue(enrichments.get(a.gtinKey), now.getTime())).slice(0, enrichPerPass(env));
    for (const a of due) {
      try {
        const k = kickdb.get(a.gtinKey);
        const r = await deps.enrich({ gtin: a.gtin, name: k?.name ?? a.name, brand: k?.brand ?? a.brand, styleCode: a.styleCode });
        await deps.exec(UPSERT_ENRICH_SQL, [a.gtinKey, r.status, r.brand, r.name, JSON.stringify({ urls: r.images, shopPriceChf: r.shopPriceChf }), r.sources.join(","), iso(now), r.errors.join(" | ") || null]);
        enrichments.set(a.gtinKey, { status: r.status, brand: r.brand, name: r.name, images: r.images, shopPriceChf: r.shopPriceChf, lastTriedAt: now });
        decisions.set(a.gtinKey, decide(a));
        report.enriched += 1;
      } catch (e) {
        report.errors.push(`${a.gtin}: recherche en ligne: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // Our rows: written as decided; the ones no longer needed go to stock 0.
  const ourRow = (k: string) => (siblings.get(k) ?? []).find((s) => isWarehouseSupplier({ supplierVariantId: s.supplierVariantId })) ?? null;
  // Galaxus has our product once a product file uploaded after our row reached the snapshot (with a margin).
  const lastUploadOk = lastUpload ? lastUpload.getTime() - PRODUCT_UPLOAD_MARGIN_MS : null;
  const seenAt = (k: string) => (ourRow(k)?.inMaster ? prior.get(k)?.masterSeenAt ?? now : null);
  const sentAt = (k: string) => {
    const seen = seenAt(k);
    return prior.get(k)?.productSentAt ?? (seen && lastUploadOk != null && seen.getTime() <= lastUploadOk ? lastUpload : null);
  };
  const upserts: WhsRow[] = [];
  const productKeys: string[] = [];
  const offerKeys: string[] = [];
  const wanted = new Set<string>();
  for (const [k, d] of decisions) {
    if (!d.whs) continue;
    wanted.add(d.whs.supplierVariantId);
    const before = ourRow(k);
    const product = productChanged(d.whs, before) || (d.whs.stock > 0 && !before?.inMaster);
    const offer = offerChanged(d.whs, before);
    if (product || offer || !before) upserts.push(d.whs);
    if (product && d.whs.stock > 0) productKeys.push(d.whs.providerKey);
    // Price and stock lines go once Galaxus has the product: on a change, and the first time it has it.
    if (sentAt(k) && (offer || !prior.get(k)?.productSentAt)) offerKeys.push(d.whs.providerKey);
  }
  const zero: SiblingRow[] = [];
  // A barcode our row hands back: the key that takes it gets its stock/price lines now, not at the next full run.
  const takers: string[] = [];
  for (const [k, list] of siblings) {
    for (const s of list) {
      if (!isWarehouseSupplier({ supplierVariantId: s.supplierVariantId }) || wanted.has(s.supplierVariantId) || s.stock <= 0) continue;
      zero.push(s);
      const taker = decisions.get(k)?.liveKey;
      if (taker && !/^WHS_/i.test(taker)) takers.push(taker);
    }
  }

  if (mode === "live") {
    try {
      for (let i = 0; i < upserts.length; i += 200) {
        const part = upserts.slice(i, i + 200);
        await deps.exec(UPSERT_SV_SQL, [JSON.stringify(part.map((r) => ({ ...r, images: r.images })))]);
        await deps.exec(UPSERT_VM_SQL, [JSON.stringify(part.map((r) => ({ supplierVariantId: r.supplierVariantId, gtin: r.gtin, providerKey: r.providerKey, kickdbVariantId: r.kickdbVariantId })))]);
      }
      report.rowsWritten = upserts.length;
      if (zero.length) await deps.exec(ZERO_SV_SQL, [zero.map((s) => s.supplierVariantId)]);
      report.rowsZeroed = zero.length;
    } catch (e) {
      report.errors.push(`écriture catalogue: ${e instanceof Error ? e.message : String(e)}`);
    }
    const patchDue = Date.now() - lastMasterPatchAt >= masterPatchMinutes(env) * 60_000;
    if (productKeys.length && deps.patchMaster && patchDue) {
      try {
        await deps.patchMaster(productKeys);
        lastMasterPatchAt = Date.now();
        report.masterPatched = productKeys.length;
      } catch (e) {
        report.errors.push(`fichier produit: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const pushKeys = [...new Set([...offerKeys, ...zero.filter((s) => s.inOffer || (s.stockQty ?? 0) > 0).map((s) => String(s.providerKey)), ...takers])].filter(Boolean);
    if (pushKeys.length && deps.push) {
      try {
        await deps.push(pushKeys);
        report.pushed = pushKeys.length;
      } catch (e) {
        report.errors.push(`envoi stock/prix: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // Status lines: every barcode on the shelf, with its reason.
  const statusRows = articles.map((a) => {
    const d = decisions.get(a.gtinKey)!;
    const p = prior.get(a.gtinKey);
    const ours = ourRow(a.gtinKey);
    const whsKey = d.whs?.providerKey ?? (ours?.providerKey ?? null);
    const masterSeenAt = seenAt(a.gtinKey);
    const productSentAt = sentAt(a.gtinKey);
    const state = d.state;
    const detail = mode === "shadow" && d.whs ? `[simulation] ${d.detail ?? ""}`.trim() : d.detail;
    report.barcodes += 1;
    report.pairs += a.pairs;
    byState[state].barcodes += 1;
    byState[state].pairs += a.pairs;
    return {
      gtinKey: a.gtinKey,
      gtin: a.gtin,
      name: a.name.slice(0, 300),
      owners: a.owners.join(","),
      pairs: a.pairs,
      sellableQty: mirror.get(a.gtinKey)?.qty ?? 0,
      state,
      reason: d.reason,
      detail,
      liveKey: d.liveKey,
      whsKey,
      masterSeenAt: iso(masterSeenAt),
      productSentAt: iso(productSentAt),
      stateSince: iso(p && p.state === state ? p.stateSince ?? now : now),
      checkedAt: iso(now),
    };
  });
  for (let i = 0; i < statusRows.length; i += 500) await deps.exec(UPSERT_STATUS_SQL, [JSON.stringify(statusRows.slice(i, i + 500))]);
  await deps.exec(DELETE_GONE_STATUS_SQL, [statusRows.map((r) => r.gtinKey)]);

  const out = done();
  await deps.exec(HEARTBEAT_SQL, [out.errors.length ? out.errors.slice(0, 5).join(" | ").slice(0, 900) : null, JSON.stringify(out)]);
  return out;
}
