import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { containedUnitGtin, gtinLookupVariants, isPackagingGtin, isValidGtinChecksum, normalizeGtin } from "./codes";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "./db";
import { conflict, invalid, notFound } from "./errors";
import { openExceptionTx } from "./exceptions";
import { releaseWrongFamilyReservationsTx } from "./familyFilter";
import { isProductFamily } from "./productFamily";
import { namedLanguages, productLanguage } from "./productLanguage";
import { assertWritesEnabled, runOperation, type OperationResult } from "./operations";
import { chartSizeEu, cleanSizeLabel, euFromLabel, labelFromKickdbUs } from "./sizeEu";
import type { ActorContext, CatalogCandidate, ItemSummary } from "./types";

/**
 * Warehouse items = stable snapshot of a catalog variant (model + size).
 *
 * A GTIN identifies a variant, never a box. Resolution order:
 *   1. warehouse alias registry (WarehouseItemAlias, unique per namespace+value);
 *   2. existing catalog, READ-ONLY (KickDBVariant / KickDBProduct, SupplierVariant) → candidates
 *      the operator confirms. Nothing is written to catalog tables.
 *   3. live lookup (optional, injected by the API layer: wider catalog tables, shop barcode, KickDB,
 *      brand page) — only when 1 and 2 found nothing, so a known code never waits for the network.
 * Unknown or ambiguous → assisted search or exception, never a silent guess.
 */

const ITEM_COLUMNS = Prisma.sql`
  i."id", i."gtin", i."brand", i."name", i."styleCode", i."colorway", i."sizeSystem", i."sizeLabel",
  i."sizeEu", i."sizeUs", i."imageUrl", i."status", i."catalogSource"`;

export async function getItem(conn: WarehouseConn, itemId: string): Promise<ItemSummary> {
  const rows = await conn.$queryRaw<ItemSummary[]>(Prisma.sql`
    SELECT ${ITEM_COLUMNS} FROM "WarehouseItem" i WHERE i."id" = ${itemId}`);
  if (!rows[0]) throw notFound("Article", { itemId });
  return rows[0];
}

/** Items already known to the warehouse for this GTIN (through the alias registry). */
export async function findItemsByGtin(conn: WarehouseConn, gtin: string): Promise<ItemSummary[]> {
  const variants = gtinLookupVariants(gtin);
  if (variants.length === 0) return [];
  return conn.$queryRaw<ItemSummary[]>(Prisma.sql`
    SELECT DISTINCT ${ITEM_COLUMNS}
    FROM "WarehouseItemAlias" a JOIN "WarehouseItem" i ON i."id" = a."itemId"
    WHERE a."namespace" = 'GTIN' AND a."value" IN (${Prisma.join(variants)}) AND i."status" <> 'MERGED'`);
}

function firstImage(images: unknown): string | null {
  if (Array.isArray(images)) {
    for (const entry of images) {
      if (typeof entry === "string" && entry) return entry;
      if (entry && typeof entry === "object") {
        const url = (entry as any).url ?? (entry as any).src;
        if (typeof url === "string" && url) return url;
      }
    }
  }
  return null;
}

/** Read-only lookup of the existing catalog for a GTIN. */
export async function findCatalogCandidatesByGtin(conn: WarehouseConn, gtin: string): Promise<CatalogCandidate[]> {
  const variants = gtinLookupVariants(gtin);
  if (variants.length === 0) return [];
  const out: CatalogCandidate[] = [];

  const kick = await conn.$queryRaw<
    {
      id: string;
      gtin: string | null;
      ean: string | null;
      sizeUs: string | null;
      sizeEu: string | null;
      name: string | null;
      brand: string | null;
      styleId: string | null;
      colorway: string | null;
      imageUrl: string | null;
    }[]
  >(Prisma.sql`
    SELECT v."id", v."gtin", v."ean", v."sizeUs", v."sizeEu", p."name", p."brand", p."styleId", p."colorway", p."imageUrl"
    FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"
    WHERE (v."gtin" IN (${Prisma.join(variants)}) OR v."ean" IN (${Prisma.join(variants)})) AND v."notFound" = false
    LIMIT 20`);
  for (const k of kick) {
    out.push({
      source: "KICKDB",
      gtin,
      brand: k.brand,
      name: k.name ?? k.styleId ?? "Article sans nom",
      styleCode: k.styleId,
      colorway: k.colorway,
      sizeSystem: k.sizeEu ? "EU" : k.sizeUs ? "US" : null,
      sizeLabel: k.sizeEu ? `EU ${k.sizeEu}` : labelFromKickdbUs(k.sizeUs),
      sizeEu: k.sizeEu,
      sizeUs: k.sizeUs,
      imageUrl: k.imageUrl,
      kickdbVariantId: k.id,
      supplierVariantId: null,
      altGtins: [],
    });
  }

  const supplier = await conn.$queryRaw<
    {
      supplierVariantId: string;
      supplierSku: string;
      supplierBrand: string | null;
      supplierProductName: string | null;
      supplierColorway: string | null;
      sizeRaw: string | null;
      sizeNormalized: string | null;
      hostedImageUrl: string | null;
      sourceImageUrl: string | null;
      images: unknown;
    }[]
  >(Prisma.sql`
    SELECT "supplierVariantId", "supplierSku", "supplierBrand", "supplierProductName", "supplierColorway",
           "sizeRaw", "sizeNormalized", "hostedImageUrl", "sourceImageUrl", "images"
    FROM "SupplierVariant" WHERE "gtin" IN (${Prisma.join(variants)}) LIMIT 20`);
  for (const s of supplier) {
    out.push({
      source: "SUPPLIER_VARIANT",
      gtin,
      brand: s.supplierBrand,
      name: s.supplierProductName ?? s.supplierSku,
      styleCode: s.supplierSku || null,
      colorway: s.supplierColorway,
      // Size kept exactly as the source gives it — no blind US/UK/EU conversion (A13).
      sizeSystem: null,
      sizeLabel: s.sizeRaw ?? s.sizeNormalized,
      sizeEu: null,
      sizeUs: null,
      imageUrl: s.hostedImageUrl ?? s.sourceImageUrl ?? firstImage(s.images),
      kickdbVariantId: null,
      supplierVariantId: s.supplierVariantId,
      altGtins: [],
    });
  }
  const merged = mergeSameVariant(out);
  out.length = 0;
  out.push(...merged);
  // The other GTINs of each variant (US UPC, EU EAN, other suppliers' codes): shown to the operator, registered on creation.
  for (const c of out.slice(0, 5)) {
    const known = await findVariantGtins(conn, { kickdbVariantId: c.kickdbVariantId, supplierVariantId: c.supplierVariantId });
    const own = new Set(gtinLookupVariants(gtin));
    const alts = new Map<string, string>();
    for (const g of known) {
      const n = normalizeGtin(g);
      if (n && !own.has(n) && !alts.has(gtinKey(n))) alts.set(gtinKey(n), n);
    }
    c.altGtins = [...alts.values()].slice(0, MAX_VARIANT_GTINS);
  }
  return out;
}

/** "EU 41 1/3", "41 1/3", "eu41.5" → "411/3" / "41.5": the size written without system or spaces. */
function bareSize(c: CatalogCandidate): string {
  const raw = c.sizeEu ?? (c.sizeSystem === "US" ? null : c.sizeLabel) ?? "";
  return String(raw).toLowerCase().replace(/^\s*eu\b/, "").replace(/\s+/g, "").replace(",", ".");
}

/**
 * One pair = one choice. The same barcode is often in StockX's catalogue AND in one or two suppliers' feeds (same style
 * code, same size, other names): shown as 3 « fiches » for one shoe. Rows of the same style code and the same size are
 * merged into one, the StockX row first (clean name, picture), keeping a supplier row's id for the links.
 */
export function mergeSameVariant(candidates: CatalogCandidate[]): CatalogCandidate[] {
  const out: CatalogCandidate[] = [];
  const keyOf = (c: CatalogCandidate) => {
    const style = String(c.styleCode ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const size = bareSize(c);
    return style && size ? `${style}|${size}` : null;
  };
  const rank = (c: CatalogCandidate) => (c.source === "KICKDB" ? 0 : c.imageUrl ? 1 : 2);
  const sorted = [...candidates].sort((a, b) => rank(a) - rank(b));
  const byKey = new Map<string, CatalogCandidate>();
  for (const c of sorted) {
    const key = keyOf(c);
    const kept = key ? byKey.get(key) : undefined;
    if (!kept) {
      const copy = { ...c };
      out.push(copy);
      if (key) byKey.set(key, copy);
      continue;
    }
    kept.supplierVariantId = kept.supplierVariantId ?? c.supplierVariantId;
    kept.kickdbVariantId = kept.kickdbVariantId ?? c.kickdbVariantId;
    kept.imageUrl = kept.imageUrl ?? c.imageUrl;
    kept.brand = kept.brand ?? c.brand;
    kept.colorway = kept.colorway ?? c.colorway;
  }
  return out;
}

// ───────────────────────────── All GTINs of one variant ─────────────────────────────

/** A mapping row only counts when it was matched by GTIN (or by hand): PENDING / NOT_FOUND / AMBIGUOUS rows prove nothing. */
const GOOD_MAPPING = Prisma.sql`m."status" IN ('SUPPLIER_GTIN', 'MATCHED')`;
const MAX_VARIANT_GTINS = 40;

/**
 * Every GTIN the existing catalog knows for ONE variant (model + size), READ ONLY:
 *   - the KickDB row itself: `gtin` (usually the US UPC) and `ean` (usually the EU EAN);
 *   - sibling KickDB rows of the same product and exactly the same size labels (duplicated regional rows);
 *   - the variant mappings pointing at those rows: their `gtin` and the GTIN of the supplier offer they map
 *     (StockX US UPC, NER EU EAN, … = the same shoe sold under another country's code).
 * Starting from a supplier row, the KickDB row is found through its mapping. Values are returned as stored (not yet validated).
 */
export async function findVariantGtins(
  conn: WarehouseConn,
  input: { kickdbVariantId?: string | null; supplierVariantId?: string | null }
): Promise<string[]> {
  const out: string[] = [];
  const kickIds = new Set<string>();
  if (input.kickdbVariantId) kickIds.add(input.kickdbVariantId);
  if (input.supplierVariantId) {
    const own = await conn.$queryRaw<{ gtin: string | null }[]>(Prisma.sql`
      SELECT "gtin" FROM "SupplierVariant" WHERE "supplierVariantId" = ${input.supplierVariantId}`);
    for (const r of own) if (r.gtin) out.push(r.gtin);
    const mapped = await conn.$queryRaw<{ kickdbVariantId: string | null }[]>(Prisma.sql`
      SELECT m."kickdbVariantId" FROM "VariantMapping" m WHERE m."supplierVariantId" = ${input.supplierVariantId} AND ${GOOD_MAPPING}`);
    for (const r of mapped) if (r.kickdbVariantId) kickIds.add(r.kickdbVariantId);
  }
  if (kickIds.size === 0) return out;
  const ids = [...kickIds];
  const siblings = await conn.$queryRaw<{ id: string; gtin: string | null; ean: string | null }[]>(Prisma.sql`
    SELECT DISTINCT s."id", s."gtin", s."ean"
    FROM "KickDBVariant" v
    JOIN "KickDBVariant" s ON s."productId" = v."productId" AND s."sizeUs" IS NOT DISTINCT FROM v."sizeUs"
                          AND s."sizeEu" IS NOT DISTINCT FROM v."sizeEu" AND s."notFound" = false
    WHERE v."id" IN (${Prisma.join(ids)})
    LIMIT 20`);
  const allIds = new Set(ids);
  for (const r of siblings) {
    allIds.add(r.id);
    if (r.gtin) out.push(r.gtin);
    if (r.ean) out.push(r.ean);
  }
  const mappings = await conn.$queryRaw<{ gtin: string | null; supplierGtin: string | null }[]>(Prisma.sql`
    SELECT m."gtin", sv."gtin" AS "supplierGtin"
    FROM "VariantMapping" m LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = m."supplierVariantId"
    WHERE m."kickdbVariantId" IN (${Prisma.join([...allIds])}) AND ${GOOD_MAPPING}
    LIMIT 100`);
  for (const r of mappings) {
    if (r.gtin) out.push(r.gtin);
    if (r.supplierGtin) out.push(r.supplierGtin);
  }
  return out;
}

/** Same trade item whatever the zero padding (UPC-12 / EAN-13 / GTIN-14): one key per code. */
const gtinKey = (g: string) => g.replace(/^0+/, "");

export type GtinLinkConflict = {
  gtin: string;
  /** The item that already owns the code (it is never rebound). */
  ownerItemId: string;
  ownerItemName: string;
  ownerSizeLabel: string | null;
  ownerStatus: string;
};
export type GtinLinkReport = {
  /** Newly registered as aliases of the item. */
  linked: string[];
  /** Already aliases of this same item (idempotent replay). */
  already: string[];
  /** Owned by ANOTHER item: reported, never moved. */
  conflicts: GtinLinkConflict[];
  /** Not a usable GTIN (bad format, bad check digit, carton code). */
  skipped: { value: string; reason: "INVALID" | "CHECKSUM" | "PACKAGING" }[];
};

/**
 * Register GTINs as aliases of an item. Idempotent; an alias owned by another item is NEVER rebound (first owner wins):
 * it comes back in `conflicts`, and with a `ctx` it also opens an « GTIN ambigu » discrepancy (one per item + code) for an admin.
 */
export async function linkGtinsTx(
  tx: WarehouseTx,
  itemId: string,
  values: (string | null | undefined)[],
  opts: { ctx?: ActorContext; requireChecksum?: boolean } = {}
): Promise<GtinLinkReport> {
  const report: GtinLinkReport = { linked: [], already: [], conflicts: [], skipped: [] };
  const seen = new Set<string>();
  for (const raw of values) {
    if (!raw) continue;
    const gtin = normalizeGtin(String(raw));
    // An all-zero code passes the check digit but names no product (junk catalogue rows carry it).
    if (!gtin || gtinLookupVariants(gtin).length === 0) {
      report.skipped.push({ value: String(raw).slice(0, 40), reason: "INVALID" });
      continue;
    }
    if (seen.has(gtinKey(gtin))) continue;
    seen.add(gtinKey(gtin));
    if (isPackagingGtin(gtin)) {
      report.skipped.push({ value: gtin, reason: "PACKAGING" });
      continue;
    }
    if (opts.requireChecksum !== false && !isValidGtinChecksum(gtin)) {
      report.skipped.push({ value: gtin, reason: "CHECKSUM" });
      continue;
    }
    const owners = async () =>
      tx.$queryRaw<{ itemId: string; name: string; sizeLabel: string | null; status: string }[]>(Prisma.sql`
        SELECT a."itemId", i."name", i."sizeLabel", i."status"
        FROM "WarehouseItemAlias" a JOIN "WarehouseItem" i ON i."id" = a."itemId"
        WHERE a."namespace" = 'GTIN' AND a."value" IN (${Prisma.join(gtinLookupVariants(gtin))})`);
    let owner = await owners();
    if (owner.length === 0) {
      const n = await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseItemAlias" ("id", "itemId", "namespace", "value")
        VALUES (${randomUUID()}, ${itemId}, 'GTIN', ${gtin}) ON CONFLICT ("namespace", "value") DO NOTHING`);
      if (Number(n) > 0) {
        report.linked.push(gtin);
        continue;
      }
      owner = await owners(); // lost a race with a concurrent writer: look again
    }
    if (owner.some((o) => o.itemId === itemId)) {
      report.already.push(gtin);
      continue;
    }
    const o = owner[0];
    if (!o) continue;
    const c: GtinLinkConflict = { gtin, ownerItemId: o.itemId, ownerItemName: o.name, ownerSizeLabel: o.sizeLabel, ownerStatus: o.status };
    report.conflicts.push(c);
    if (opts.ctx) {
      await openExceptionTx(
        tx,
        { type: "AMBIGUOUS_GTIN", rawCode: gtin, details: { kind: "GTIN_LINK_CONFLICT", itemId, ...c }, opKey: `gtin-link-conflict:${itemId}:${gtinKey(gtin)}` },
        opts.ctx
      );
    }
  }
  return report;
}

const norm = (v: string | null | undefined) => String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9.]+/g, "");

/**
 * Candidates "agree" when they describe the same style and the same size. Different styles or
 * sizes behind one GTIN = two variants disputing a code (A12): the operator must arbitrate.
 */
/** The words of a product name that carry meaning (brand, model, colour): lower-case, 3+ characters, no sizes. */
function nameTokens(name: string | null | undefined): Set<string> {
  return new Set(
    String(name ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
  );
}

/**
 * Two names describe the same shoe when they share a good part of their words. Sources word the same pair
 * differently ("Yeezy Slide Slate Marine" / "adidas Yeezy Slide 'Slate Marine'"): only a clear miss counts.
 */
export function namesAgree(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (ta.size === 0 || tb.size === 0) return true;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared += 1;
  return shared / Math.min(ta.size, tb.size) >= 0.4;
}

export function candidatesAgree(candidates: CatalogCandidate[]): boolean {
  if (candidates.length <= 1) return true;
  // Names are compared as well as codes: a wrong barcode on one source gives another shoe's name.
  for (let i = 1; i < candidates.length; i += 1) if (!namesAgree(candidates[0].name, candidates[i].name)) return false;
  // One edition (language) = one barcode: « (FR) » next to « Sprache: Englisch » means one source is wrong.
  if (namedLanguages(candidates).length > 1) return false;
  const styles = new Set(candidates.map((c) => norm(c.styleCode)).filter(Boolean));
  const sizeKey = (c: CatalogCandidate) => norm(c.sizeUs ? `us${c.sizeUs}` : c.sizeEu ? `eu${c.sizeEu}` : c.sizeLabel);
  // KickDB (US / EU) and supplier rows (raw label) write sizes differently: compare within a source
  // only. A row without any size next to a sized one is a disagreement too.
  const sizesOf = (source: CatalogCandidate["source"]) => new Set(candidates.filter((c) => c.source === source).map(sizeKey));
  return styles.size <= 1 && sizesOf("KICKDB").size <= 1 && sizesOf("SUPPLIER_VARIANT").size <= 1 && sizesOf("ONLINE").size <= 1;
}

export type GtinResolution =
  | {
      status: "ITEM";
      gtin: string;
      checksumValid: boolean;
      item: ItemSummary;
      /** Set when the catalogue sources (StockX, suppliers) describe another shoe or size under this barcode. */
      warning: string | null;
    }
  | { status: "AMBIGUOUS_ITEMS"; gtin: string; checksumValid: boolean; items: ItemSummary[] }
  | { status: "CANDIDATES"; gtin: string; checksumValid: boolean; candidates: CatalogCandidate[]; agree: boolean }
  /** Carton / inner-pack code: ask for the box barcode. `containedGtin` is shown as a hint only (A15). */
  | { status: "PACKAGING"; gtin: string; checksumValid: boolean; containedGtin: string | null; message: string }
  | { status: "UNKNOWN"; gtin: string; checksumValid: boolean; liveLookup: LiveLookupOutcome };

/** What the live lookup did for an unknown code: not wired, searched and found nothing, or failed / timed out. */
export type LiveLookupOutcome = "OFF" | "MISS" | "ERROR";

/**
 * Online identification of a GTIN our own tables do not know. Injected by the API layer (this module
 * imports no catalog or network code). Returns candidates only; never writes anything.
 */
export type LiveCatalogLookup = (gtin: string) => Promise<CatalogCandidate[]>;

/**
 * Safety net around the live lookup, which ends on its own deadline (30 s) and returns what it found by then.
 * The scan screens wait 45 s (SCAN_TIMEOUT_MS), so whatever the search finds reaches the operator.
 */
export const LIVE_LOOKUP_BUDGET_MS = 34_000;

let liveCatalogLookup: LiveCatalogLookup | null = null;
/** Style / SKU search (HQ8716) against KickDB. Injected by the API layer; the module does not call the network itself. */
export type StyleCatalogLookup = (query: string) => Promise<CatalogCandidate[]>;
let styleCatalogLookup: StyleCatalogLookup | null = null;
export function setStyleCatalogLookup(fn: StyleCatalogLookup | null): void {
  styleCatalogLookup = fn;
}

export function setLiveCatalogLookup(fn: LiveCatalogLookup | null): void {
  liveCatalogLookup = fn;
}

async function runLiveLookup(gtin: string): Promise<{ outcome: LiveLookupOutcome; candidates: CatalogCandidate[] }> {
  if (!liveCatalogLookup) return { outcome: "OFF", candidates: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([
      liveCatalogLookup(gtin),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("live lookup timeout")), LIVE_LOOKUP_BUDGET_MS);
      }),
    ]);
    // The scanned code is the identity: a candidate without a name is unusable, and its GTIN is the one scanned.
    const candidates = found.filter((c) => c && String(c.name ?? "").trim()).map((c) => ({ ...c, gtin }));
    return { outcome: "MISS", candidates };
  } catch {
    return { outcome: "ERROR", candidates: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Style codes are compared on the brand's code only: a size glued at the end (« DD1503-801-38.5 », « KJ3431-40 2/3 »)
 * is dropped, and « 315122-001/CW2288-001 » holds two codes, either one matching is enough.
 */
function styleParts(v: string | null | undefined): string[] {
  const s = String(v ?? "").trim().replace(/[-\s]\d{1,2}(?:[.,]\d)?(?:\s*[123]\/[23])?$/, "");
  return s.split("/").map((x) => norm(x)).filter((x) => x.length >= 4);
}

export function stylesAgree(a: string | null | undefined, b: string | null | undefined): boolean {
  const pa = styleParts(a);
  const pb = styleParts(b);
  if (pa.length === 0 || pb.length === 0) return true;
  return pa.some((x) => pb.some((y) => x === y || (Math.min(x.length, y.length) >= 6 && (x.startsWith(y) || y.startsWith(x)))));
}

/** Only StockX feeds carry the brand's style code; other suppliers use their own article numbers (« 10950 », « p0000005310301 »). */
const supplierStyle = (sku: string | null, providerKey: string | null) =>
  providerKey && /^stx/i.test(providerKey) && sku && !/\s/.test(sku.trim()) ? sku : null;

const bareEu = (v: string | null | undefined) => String(v ?? "").toLowerCase().replace(/^\s*eu\b\.?/, "").replace(/\s+/g, "").replace(",", ".").replace(/\.0$/, "");
const describe = (c: { name: string | null; sizeLabel: string | null; sizeEu: string | null }) =>
  `« ${c.name ?? "?"}${c.sizeEu ? ` EU ${c.sizeEu}` : c.sizeLabel ? ` ${c.sizeLabel}` : ""} »`;

/**
 * A known barcode is cross-checked against what the catalogue sources say for it (StockX / KickDB, supplier feeds):
 * another style code, another EU size or another name under the same code means one of them is wrong (a wrong GTIN on
 * StockX happens). Read-only, cheap (two indexed reads), never blocks: the operator gets a warning to read the box.
 */
export async function itemCrossCheck(conn: WarehouseConn, gtin: string, item: ItemSummary): Promise<string | null> {
  const variants = gtinLookupVariants(gtin);
  if (variants.length === 0) return null;
  try {
    const [kick, supplier] = await Promise.all([
      conn.$queryRaw<{ name: string | null; styleId: string | null; sizeEu: string | null }[]>(Prisma.sql`
        SELECT p."name", p."styleId", v."sizeEu" FROM "KickDBVariant" v JOIN "KickDBProduct" p ON p."id" = v."productId"
        WHERE (v."gtin" IN (${Prisma.join(variants)}) OR v."ean" IN (${Prisma.join(variants)})) AND v."notFound" = false LIMIT 5`),
      conn.$queryRaw<{ name: string | null; sku: string | null; sizeRaw: string | null; providerKey: string | null }[]>(Prisma.sql`
        SELECT "supplierProductName" AS "name", "supplierSku" AS "sku", "sizeRaw", "providerKey" FROM "SupplierVariant"
        WHERE "gtin" IN (${Prisma.join(variants)}) LIMIT 5`),
    ]);
    const itemSize = bareEu(item.sizeEu ?? (item.sizeSystem === "US" ? null : item.sizeLabel));
    const problems: string[] = [];
    // Same style code = same product, whatever the wording of the name (languages, collab titles); the name decides only without codes.
    const sameProduct = (style: string | null, name: string | null) =>
      styleParts(item.styleCode).length && styleParts(style).length ? stylesAgree(item.styleCode, style) : namesAgree(item.name, name);
    const confirmedByStockx = kick.some((k) => sameProduct(k.styleId, k.name) && (!itemSize || !k.sizeEu || bareEu(k.sizeEu) === itemSize));
    for (const k of kick) {
      const size = bareEu(k.sizeEu);
      if (!sameProduct(k.styleId, k.name) || (itemSize && size && size !== itemSize)) {
        problems.push(`StockX / KickDB : ${describe({ name: k.name, sizeLabel: null, sizeEu: k.sizeEu })}`);
      }
    }
    for (const s of supplier) {
      const raw = String(s.sizeRaw ?? "");
      // Supplier sizes are compared only when written as an EU size (StockX feeds write "EU 42"); letters and US sizes are not.
      const size = /^\s*eu\b/i.test(raw) || /^\d{2}(\.\d)?$/.test(raw.trim()) ? bareEu(raw) : "";
      // A shop feed names the product its own way (« Arizona EVA Badelatschen Herren »): once StockX confirms the pair, only its size is compared.
      const nameCounts = !confirmedByStockx || supplierStyle(s.sku, s.providerKey) !== null;
      if ((nameCounts && !sameProduct(supplierStyle(s.sku, s.providerKey), s.name)) || (itemSize && size && size !== itemSize)) {
        const who = s.providerKey && /^stx/i.test(s.providerKey) ? "StockX" : "fournisseur";
        problems.push(`${who} : ${describe({ name: s.name, sizeLabel: s.sizeRaw, sizeEu: null })}`);
      }
    }
    const language = productLanguage(item.name, item.sizeLabel);
    for (const s of language ? supplier : []) {
      const other = productLanguage(s.name, s.sizeRaw);
      if (other && other !== language) problems.unshift(`langue : ${language} à l'entrepôt, ${other} chez un fournisseur ${describe({ name: s.name, sizeLabel: null, sizeEu: null })}`);
    }
    if (problems.length === 0) return null;
    const unique = [...new Set(problems)].slice(0, 3);
    return `Les sources ne décrivent pas la même paire sous ce code-barres. Entrepôt : ${describe(item)} — ${unique.join(" ; ")}. Lisez la boîte avant de confirmer ; si l'étiquette est fausse, signalez-le.`;
  } catch {
    return null;
  }
}

export const PACKAGING_GTIN_MESSAGE = "Code de carton (emballage collectif) : scanner le code-barres de la boîte, ou chercher le modèle.";

/** Read-only: what does this GTIN designate? Never creates anything. */
export async function resolveGtin(conn: WarehouseConn, rawGtin: string): Promise<GtinResolution> {
  const gtin = normalizeGtin(rawGtin);
  if (!gtin) throw invalid("GTIN attendu : 8 à 14 chiffres, lus comme du texte (zéros initiaux conservés).");
  const checksumValid = isValidGtinChecksum(gtin);
  const items = await findItemsByGtin(conn, gtin);
  if (items.length === 1) return { status: "ITEM", gtin, checksumValid, item: items[0], warning: await itemCrossCheck(conn, gtin, items[0]) };
  if (items.length > 1) return { status: "AMBIGUOUS_ITEMS", gtin, checksumValid, items };
  // A carton code never identifies one box — unless someone registered it deliberately as an alias (handled above).
  if (isPackagingGtin(gtin)) return { status: "PACKAGING", gtin, checksumValid, containedGtin: containedUnitGtin(gtin), message: PACKAGING_GTIN_MESSAGE };
  let candidates = await findCatalogCandidatesByGtin(conn, gtin);
  let liveLookup: LiveLookupOutcome = "OFF";
  if (candidates.length === 0) {
    const live = await runLiveLookup(gtin);
    candidates = live.candidates;
    liveLookup = live.outcome;
  }
  if (candidates.length === 0) return { status: "UNKNOWN", gtin, checksumValid, liveLookup };
  return { status: "CANDIDATES", gtin, checksumValid, candidates, agree: candidatesAgree(candidates) };
}

export type CreateItemInput = {
  gtin?: string | null;
  brand?: string | null;
  name: string;
  styleCode?: string | null;
  colorway?: string | null;
  sizeSystem?: string | null;
  sizeLabel?: string | null;
  sizeEu?: string | null;
  sizeUs?: string | null;
  imageUrl?: string | null;
  kickdbVariantId?: string | null;
  supplierVariantId?: string | null;
  catalogSource?: "KICKDB" | "SUPPLIER_VARIANT" | "ONLINE" | "MANUAL";
  /** No GTIN / unconfirmed identification: stays PROVISIONAL and blocks sale until confirmed (A10). */
  provisional?: boolean;
  /** Other GTINs of the same variant (regional codes), registered as aliases next to the primary one. */
  altGtins?: string[];
};

export type CreateItemResult = { item: ItemSummary; created: boolean; gtinLinks?: GtinLinkReport };

function buildSearchText(i: CreateItemInput): string {
  return [i.brand, i.name, i.styleCode, i.colorway, i.sizeLabel, i.sizeEu ? `eu ${i.sizeEu}` : "", i.sizeUs ? `us ${i.sizeUs}` : "", i.gtin]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/**
 * Every OTHER code of the variant behind an item being created / identified from a catalogue candidate: the
 * candidate's `altGtins`, and whatever the catalogue tables say for its KickDB / supplier row. Only when there is a catalogue
 * reference or explicit alternatives (a hand-made item has nothing to enrich).
 */
async function linkVariantGtinsTx(tx: WarehouseTx, itemId: string, input: CreateItemInput, ctx?: ActorContext): Promise<GtinLinkReport | undefined> {
  if (!input.kickdbVariantId && !input.supplierVariantId && !(input.altGtins && input.altGtins.length > 0)) return undefined;
  // The primary GTIN is registered by createItemTx itself (or already owned by the existing item).
  const values: (string | null | undefined)[] = [...(input.altGtins ?? [])];
  if (input.kickdbVariantId || input.supplierVariantId) {
    values.push(...(await findVariantGtins(tx, { kickdbVariantId: input.kickdbVariantId, supplierVariantId: input.supplierVariantId })));
  }
  return linkGtinsTx(tx, itemId, values, { ctx });
}

/** Pure: the one EU size the catalogue rows agree on, or null (none, or rows that disagree). */
export function agreedSizeEu(values: (string | null | undefined)[]): string | null {
  const sizes = [...new Set(values.map((v) => String(v ?? "").trim().replace(/^eu\s*/i, "").replace(/,/g, ".")).filter(Boolean))];
  return sizes.length === 1 ? sizes[0] : null;
}

/**
 * EU size of these barcodes in KickDB, when every row agrees on one. StockX and the supplier feeds often give the size in
 * US only (« US M 8 », « US W 8 ») while KickDB holds the EU size of the same barcode: without it the pair shows « US 8 »,
 * finds no EU offer and cannot match an EU order line (Dr. Martens 1461 and Hoka Clifton 10, received 2026-12-05).
 */
export async function kickdbSizeEuForGtins(conn: WarehouseConn, gtins: (string | null | undefined)[]): Promise<string | null> {
  const variants = [...new Set(gtins.flatMap((g) => (g ? gtinLookupVariants(String(g)) : [])))];
  if (variants.length === 0) return null;
  const rows = await conn
    .$queryRaw<{ sizeEu: string | null }[]>(Prisma.sql`
      SELECT DISTINCT v."sizeEu" FROM "KickDBVariant" v
      WHERE (v."gtin" IN (${Prisma.join(variants)}) OR v."ean" IN (${Prisma.join(variants)}))
        AND v."notFound" = false AND v."sizeEu" IS NOT NULL AND v."sizeEu" <> '' LIMIT 5`)
    .catch(() => []);
  return agreedSizeEu(rows.map((r) => r.sizeEu));
}

export async function createItemTx(tx: WarehouseTx, input: CreateItemInput, ctx?: ActorContext): Promise<CreateItemResult> {
  const name = String(input.name ?? "").trim();
  if (!name) throw invalid("Nom de l'article requis.");
  const gtin = input.gtin ? normalizeGtin(input.gtin) : null;
  if (input.gtin && !gtin) throw invalid("GTIN invalide : 8 à 14 chiffres.");
  if (gtin && isPackagingGtin(gtin)) throw invalid(PACKAGING_GTIN_MESSAGE, { gtin, containedGtin: containedUnitGtin(gtin) });

  if (gtin) {
    const existing = await findItemsByGtin(tx, gtin);
    if (existing.length === 1) return { item: existing[0], created: false, gtinLinks: await linkVariantGtinsTx(tx, existing[0].id, input, ctx) };
    if (existing.length > 1) {
      throw conflict("AMBIGUOUS_GTIN", "Ce GTIN désigne déjà plusieurs articles : arbitrage requis.", {
        itemIds: existing.map((e) => e.id),
      });
    }
  }

  const id = randomUUID();
  const status = input.provisional || !gtin ? "PROVISIONAL" : "ACTIVE";
  // « US US M » → « M ». The EU size: the one the label already states (« 40.5 »), else KickDB for the same barcode
  // when it is certain, else the brand chart for a US size (kids « Y »/« C » sizes included).
  input = { ...input, sizeLabel: cleanSizeLabel(input.sizeLabel) };
  if (!input.sizeEu?.trim()) {
    const eu =
      euFromLabel(input.sizeLabel) ??
      (gtin ? await kickdbSizeEuForGtins(tx, [gtin, ...(input.altGtins ?? [])]) : null) ??
      chartSizeEu({ brand: input.brand, name, sizeLabel: input.sizeLabel });
    if (eu) input = { ...input, sizeEu: eu };
  }
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseItem"
      ("id", "gtin", "brand", "name", "styleCode", "colorway", "sizeSystem", "sizeLabel", "sizeEu", "sizeUs", "imageUrl",
       "kickdbVariantId", "supplierVariantId", "catalogSource", "status", "searchText")
    VALUES
      (${id}, ${gtin}, ${input.brand?.trim() || null}, ${name}, ${input.styleCode?.trim() || null},
       ${input.colorway?.trim() || null}, ${input.sizeSystem?.trim() || null}, ${input.sizeLabel?.trim() || null},
       ${input.sizeEu?.trim() || null}, ${input.sizeUs?.trim() || null}, ${input.imageUrl?.trim() || null},
       ${input.kickdbVariantId ?? null}, ${input.supplierVariantId ?? null}, ${input.catalogSource ?? "MANUAL"},
       ${status}, ${buildSearchText({ ...input, name, gtin })})`);

  const aliases: [string, string | null | undefined][] = [
    ["GTIN", gtin],
    ["KICKDB_VARIANT", input.kickdbVariantId],
    ["SUPPLIER_VARIANT", input.supplierVariantId],
  ];
  for (const [namespace, value] of aliases) {
    if (!value) continue;
    // An alias already owned by another item is left alone (first owner wins; an admin arbitrates).
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseItemAlias" ("id", "itemId", "namespace", "value")
      VALUES (${randomUUID()}, ${id}, ${namespace}, ${value})
      ON CONFLICT ("namespace", "value") DO NOTHING`);
  }
  const gtinLinks = await linkVariantGtinsTx(tx, id, input, ctx);
  return { item: await getItem(tx, id), created: true, gtinLinks };
}

export async function createItem(db: WarehouseDb, input: CreateItemInput, ctx?: ActorContext): Promise<CreateItemResult> {
  assertWritesEnabled();
  return withTx(db, (tx) => createItemTx(tx, input, ctx));
}

/**
 * A10 — a box without a usable GTIN is received under a PROVISIONAL article, which blocks its
 * sale. Once somebody identified the model for certain, this confirms the article: optional
 * corrections, optional GTIN (attached as an alias — refused when it already designates another
 * article), then ACTIVE. The pairs keep their UUID and QR; the sale right is NOT granted here.
 */
export async function confirmItem(
  db: WarehouseDb,
  input: {
    opKey: string;
    itemId: string;
    gtin?: string | null;
    brand?: string | null;
    name?: string | null;
    styleCode?: string | null;
    colorway?: string | null;
    sizeLabel?: string | null;
    sizeEu?: string | null;
    sizeUs?: string | null;
    note: string;
  },
  ctx: ActorContext
): Promise<OperationResult<{ item: ItemSummary; confirmed: boolean; pairs: number; note: string }>> {
  const note = String(input.note ?? "").trim();
  if (note.length < 3) throw invalid("Indiquer comment l'article a été identifié (étiquette intérieure, facture, fiche modèle…).");
  // The operation ledger keeps who confirmed, when and on which proof (request + actor).
  return runOperation(db, { opKey: input.opKey, kind: "ITEM_CONFIRM", request: input, ctx }, async (tx) => {
    const rows = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "gtin", "brand", "name", "styleCode", "colorway", "sizeSystem", "sizeLabel", "sizeEu", "sizeUs", "status"
      FROM "WarehouseItem" WHERE "id" = ${input.itemId} FOR UPDATE`);
    const cur = rows[0];
    if (!cur || cur.status === "MERGED") throw notFound("Article");
    const pairs = async () =>
      (await tx.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM "WarehouseUnit" WHERE "itemId" = ${cur.id} AND "presence" <> 'OUT'`))[0].n;
    if (cur.status === "ACTIVE") return { item: await getItem(tx, cur.id), confirmed: false, pairs: await pairs(), note };

    const gtin = input.gtin ? normalizeGtin(input.gtin) : cur.gtin;
    if (input.gtin && !gtin) throw invalid("GTIN invalide : 8 à 14 chiffres.");
    if (gtin && isPackagingGtin(gtin)) throw invalid(PACKAGING_GTIN_MESSAGE, { gtin });
    if (gtin) {
      const owners = (await findItemsByGtin(tx, gtin)).filter((i) => i.id !== cur.id);
      if (owners.length) {
        throw conflict("AMBIGUOUS_GTIN", "Ce GTIN désigne déjà un autre article : corriger la variante des paires vers cet article au lieu de confirmer celui-ci.", {
          itemIds: owners.map((o) => o.id),
        });
      }
    }
    const pick = (next: string | null | undefined, prev: string | null) => (next === undefined || next === null ? prev : next.trim() || null);
    const merged = {
      gtin,
      brand: pick(input.brand, cur.brand),
      name: pick(input.name, cur.name) ?? cur.name,
      styleCode: pick(input.styleCode, cur.styleCode),
      colorway: pick(input.colorway, cur.colorway),
      sizeLabel: pick(input.sizeLabel, cur.sizeLabel),
      sizeEu: pick(input.sizeEu, cur.sizeEu),
      sizeUs: pick(input.sizeUs, cur.sizeUs),
    };
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseItem"
      SET "gtin" = ${merged.gtin}, "brand" = ${merged.brand}, "name" = ${merged.name}, "styleCode" = ${merged.styleCode},
          "colorway" = ${merged.colorway}, "sizeLabel" = ${merged.sizeLabel}, "sizeEu" = ${merged.sizeEu}, "sizeUs" = ${merged.sizeUs},
          "status" = 'ACTIVE', "searchText" = ${buildSearchText(merged)}, "updatedAt" = now()
      WHERE "id" = ${cur.id}`);
    if (merged.gtin) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseItemAlias" ("id", "itemId", "namespace", "value")
        VALUES (${randomUUID()}, ${cur.id}, 'GTIN', ${merged.gtin}) ON CONFLICT ("namespace", "value") DO NOTHING`);
    }
    return { item: await getItem(tx, cur.id), confirmed: true, pairs: await pairs(), note };
  });
}

/**
 * Create (or reuse) the warehouse item for a confirmed catalog candidate, and register ALL known GTINs of that variant
 * (W-51): the candidate's own code, its `altGtins` (regional codes of the same size) and everything the catalogue tables
 * hold for its KickDB / supplier row (`findVariantGtins`), as GTIN aliases of the same item, in the same transaction.
 * Scanning any of them later finds this item. `scannedGtin` is the code actually read on the box: also registered.
 * Idempotent (replaying changes nothing: `gtinLinks.already`). An alias owned by another item is NEVER rebound: it comes
 * back in `gtinLinks.conflicts` and, with `ctx`, opens a « GTIN ambigu » discrepancy for an admin.
 */
export async function createItemFromCandidate(
  db: WarehouseDb,
  candidate: CatalogCandidate,
  scannedGtin?: string | null,
  ctx?: ActorContext
): Promise<CreateItemResult> {
  assertWritesEnabled();
  return withTx(db, async (tx) => {
    const scanned = scannedGtin ? normalizeGtin(scannedGtin) : null;
    const res = await createItemTx(
      tx,
      {
        gtin: candidate.gtin,
        brand: candidate.brand,
        name: candidate.name,
        styleCode: candidate.styleCode,
        colorway: candidate.colorway,
        sizeSystem: candidate.sizeSystem,
        sizeLabel: candidate.sizeLabel,
        sizeEu: candidate.sizeEu,
        sizeUs: candidate.sizeUs,
        imageUrl: candidate.imageUrl,
        kickdbVariantId: candidate.kickdbVariantId,
        supplierVariantId: candidate.supplierVariantId,
        catalogSource: candidate.source,
        altGtins: Array.isArray(candidate.altGtins) ? candidate.altGtins.slice(0, MAX_VARIANT_GTINS) : [],
      },
      ctx
    );
    // The code read on the box is the operator's own evidence: registered even when its check digit is odd (never for a carton code).
    if (scanned && !isPackagingGtin(scanned)) {
      const extra = await linkGtinsTx(tx, res.item.id, [scanned], { ctx, requireChecksum: false });
      res.gtinLinks = {
        linked: [...(res.gtinLinks?.linked ?? []), ...extra.linked],
        already: [...(res.gtinLinks?.already ?? []), ...extra.already.filter((g) => !res.gtinLinks?.already.includes(g) && !res.gtinLinks?.linked.includes(g))],
        conflicts: [...(res.gtinLinks?.conflicts ?? []), ...extra.conflicts.filter((c) => !res.gtinLinks?.conflicts.some((x) => x.gtin === c.gtin))],
        skipped: [...(res.gtinLinks?.skipped ?? []), ...extra.skipped],
      };
    }
    return res;
  });
}

/**
 * Staff gesture « Lier un autre GTIN »: attach one more GTIN (typed or scanned) to this item, so that scanning that code
 * resolves here. Refused when the code already designates ANOTHER item (the error names it; nothing is rebound), when
 * it is a carton code or when its check digit is wrong (a typo would silently hijack another product's scans). Idempotent.
 */
export async function linkItemGtin(
  db: WarehouseDb,
  input: { opKey: string; itemId: string; gtin: string },
  ctx: ActorContext
): Promise<OperationResult<{ item: ItemSummary; gtin: string; linked: boolean }>> {
  const gtin = normalizeGtin(String(input.gtin ?? ""));
  if (!gtin) throw invalid("GTIN attendu : 8 à 14 chiffres, lus comme du texte (zéros initiaux conservés).");
  if (isPackagingGtin(gtin)) throw invalid(PACKAGING_GTIN_MESSAGE, { gtin, containedGtin: containedUnitGtin(gtin) });
  if (!isValidGtinChecksum(gtin)) throw invalid("Ce GTIN a une clé de contrôle fausse : relire ou rescanner le code-barres.", { gtin });
  return runOperation(db, { opKey: input.opKey, kind: "ITEM_LINK_GTIN", request: { itemId: input.itemId, gtin }, ctx }, async (tx) => {
    const cur = await tx.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`SELECT "id", "status" FROM "WarehouseItem" WHERE "id" = ${input.itemId} FOR UPDATE`);
    if (!cur[0] || cur[0].status === "MERGED") throw notFound("Article", { itemId: input.itemId });
    const report = await linkGtinsTx(tx, input.itemId, [gtin]);
    const c = report.conflicts[0];
    if (c) {
      throw conflict(
        "GTIN_BOUND_ELSEWHERE",
        `Ce GTIN est déjà lié à un autre article : « ${c.ownerItemName} »${c.ownerSizeLabel ? `, pointure ${c.ownerSizeLabel}` : ""}. Rien n'a été changé.`,
        { ...c }
      );
    }
    return { item: await getItem(tx, input.itemId), gtin, linked: report.linked.length > 0 };
  });
}

/** The GTIN aliases of an item (primary first), for its detail page. */
export async function listItemGtins(conn: WarehouseConn, itemId: string): Promise<{ gtin: string; primary: boolean; linkedAt: string }[]> {
  const rows = await conn.$queryRaw<{ value: string; createdAt: Date; primary: boolean }[]>(Prisma.sql`
    SELECT a."value", a."createdAt", (a."value" = i."gtin") AS "primary"
    FROM "WarehouseItemAlias" a JOIN "WarehouseItem" i ON i."id" = a."itemId"
    WHERE a."itemId" = ${itemId} AND a."namespace" = 'GTIN'
    ORDER BY (a."value" = i."gtin") DESC, a."createdAt", a."value"`);
  return rows.map((r) => ({ gtin: r.value, primary: Boolean(r.primary), linkedAt: r.createdAt.toISOString() }));
}

/** Attach another identifier to an item. A value already owned elsewhere is a conflict, never moved silently. */
export async function addItemAlias(
  db: WarehouseDb,
  input: { itemId: string; namespace: string; value: string }
): Promise<{ added: boolean }> {
  assertWritesEnabled();
  const namespace = String(input.namespace ?? "").trim().toUpperCase();
  const allowed = ["GTIN", "SKU", "MPN", "STOCKX_VARIANT", "KICKDB_VARIANT", "SUPPLIER_VARIANT", "EXTERNAL"];
  if (!allowed.includes(namespace)) throw invalid(`Espace d'alias attendu : ${allowed.join(", ")}.`);
  let value = String(input.value ?? "").trim();
  if (namespace === "GTIN") {
    const gtin = normalizeGtin(value);
    if (!gtin) throw invalid("GTIN invalide : 8 à 14 chiffres.");
    value = gtin;
  }
  if (!value) throw invalid("Valeur d'alias requise.");
  await getItem(db, input.itemId);
  const owner = await db.$queryRaw<{ itemId: string }[]>(Prisma.sql`
    SELECT "itemId" FROM "WarehouseItemAlias" WHERE "namespace" = ${namespace} AND "value" = ${value}`);
  if (owner[0]) {
    if (owner[0].itemId === input.itemId) return { added: false };
    throw conflict("AMBIGUOUS_GTIN", "Cet identifiant désigne déjà un autre article : arbitrage requis.", {
      itemId: owner[0].itemId,
    });
  }
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseItemAlias" ("id", "itemId", "namespace", "value")
    VALUES (${randomUUID()}, ${input.itemId}, ${namespace}, ${value})`);
  return { added: true };
}

/** Server-side search of warehouse items (brand, model, style, size, GTIN). */
export async function searchItems(conn: WarehouseConn, query: string, limit = 25): Promise<ItemSummary[]> {
  const q = String(query ?? "").trim().toLowerCase().replace(/[%_\\]/g, "");
  if (q.length < 2) return [];
  const terms = q.split(/\s+/).filter(Boolean).slice(0, 6);
  const conds = terms.map((t) => Prisma.sql`i."searchText" LIKE ${`%${t}%`}`);
  return conn.$queryRaw<ItemSummary[]>(Prisma.sql`
    SELECT ${ITEM_COLUMNS} FROM "WarehouseItem" i
    WHERE i."status" <> 'MERGED' AND ${Prisma.join(conds, " AND ")}
    ORDER BY i."name", i."sizeLabel" LIMIT ${Math.min(100, Math.max(1, limit))}`);
}

/** "HQ 8716" and "HQ-8716" both become "HQ8716", so a style code matches with or without spaces. */
export function catalogSearchNeedles(query: string): string[] {
  const raw = String(query ?? "").trim().replace(/[%_\\]/g, "");
  const compact = raw.replace(/[\s-]+/g, "");
  const out: string[] = [];
  if (raw.length >= 3) out.push(raw);
  if (compact.length >= 3 && compact.toLowerCase() !== raw.toLowerCase()) out.push(compact);
  return out;
}

function catalogKey(c: CatalogCandidate): string {
  return `${(c.styleCode ?? "").replace(/[\s-]/g, "").toUpperCase()}|${c.sizeLabel ?? ""}|${c.name}`;
}

/**
 * Assisted search when the GTIN is absent or unknown (A10). Local KickDB tables first (spaces ignored on the
 * style code). A style-code query the local tables do not cover (HQ8716) is asked to KickDB, injected by the
 * API layer, and comes back as one row per size to pick. Read-only.
 */
export async function searchCatalog(conn: WarehouseConn, query: string, limit = 80): Promise<CatalogCandidate[]> {
  const needles = catalogSearchNeedles(query);
  if (needles.length === 0) return [];
  const cap = Math.min(200, Math.max(1, limit));
  const local = await searchCatalogTables(conn, needles, cap);
  const compact = needles[needles.length - 1];
  const covered = local.some((c) => (c.styleCode ?? "").replace(/[\s-]/g, "").toUpperCase().includes(compact.toUpperCase()));
  // Local tables miss uncommon products. A name ("tasse send"), a style code, or a typed barcode all ask the injected
  // search (our order / purchase tables, KickDB, Google style pages). The query keeps its dash: shops index HV8291-100.
  const onlineQuery = query.trim();
  if (covered || !styleCatalogLookup || compact.length < 3) return local.slice(0, cap);
  try {
    const online = await Promise.race([
      styleCatalogLookup(onlineQuery),
      new Promise<CatalogCandidate[]>((resolve) => setTimeout(() => resolve([]), 20_000)),
    ]);
    const seen = new Set(local.map(catalogKey));
    const merged = [...local];
    for (const c of online) {
      const key = catalogKey(c);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(c);
    }
    return merged.slice(0, cap);
  } catch {
    return local.slice(0, cap);
  }
}

async function searchCatalogTables(conn: WarehouseConn, needles: string[], limit: number): Promise<CatalogCandidate[]> {
  const compact = needles[needles.length - 1];
  const likes = needles.map((n) => `%${n}%`);
  const rows = await conn.$queryRaw<
    {
      id: string;
      gtin: string | null;
      ean: string | null;
      sizeUs: string | null;
      sizeEu: string | null;
      name: string | null;
      brand: string | null;
      styleId: string | null;
      colorway: string | null;
      imageUrl: string | null;
    }[]
  >(Prisma.sql`
    SELECT v."id", v."gtin", v."ean", v."sizeUs", v."sizeEu", p."name", p."brand", p."styleId", p."colorway", p."imageUrl"
    FROM "KickDBProduct" p JOIN "KickDBVariant" v ON v."productId" = p."id"
    WHERE p."id" IN (
      SELECT "id" FROM "KickDBProduct"
      WHERE "styleId" ILIKE ANY(${likes}::text[])
         OR replace(replace("styleId", ' ', ''), '-', '') ILIKE ${`%${compact}%`}
         OR "name" ILIKE ANY(${likes}::text[])
         OR "urlKey" ILIKE ANY(${likes}::text[])
      ORDER BY "name" LIMIT 8)
      AND v."notFound" = false
    ORDER BY p."name", v."sizeUs" LIMIT ${limit}`);
  return rows.map((k) => ({
    source: "KICKDB" as const,
    gtin: k.gtin ?? k.ean ?? "",
    brand: k.brand,
    name: k.name ?? k.styleId ?? "Article sans nom",
    styleCode: k.styleId,
    colorway: k.colorway,
    sizeSystem: k.sizeEu ? "EU" : k.sizeUs ? "US" : null,
    sizeLabel: k.sizeEu ? `EU ${k.sizeEu}` : labelFromKickdbUs(k.sizeUs),
    sizeEu: k.sizeEu,
    sizeUs: k.sizeUs,
    imageUrl: k.imageUrl,
    kickdbVariantId: k.id,
    supplierVariantId: null,
  }));
}

/**
 * The barcode read on the box, kept on the variant the operator picked by hand, so the next scan of that
 * code (a 4… UPC when the catalogue knows the 191… EAN) finds the same size. A carton code is ignored.
 * A code already owned by another item is reported and not moved. A wrong check digit is still kept:
 * it is the code that was on the box.
 */
export async function rememberScannedGtin(db: WarehouseDb, input: { itemId: string; gtin: string }): Promise<GtinLinkReport> {
  assertWritesEnabled();
  const gtin = normalizeGtin(String(input.gtin ?? ""));
  const empty: GtinLinkReport = { linked: [], already: [], conflicts: [], skipped: [] };
  if (!gtin || isPackagingGtin(gtin)) return empty;
  await getItem(db, input.itemId);
  return withTx(db, (tx) => linkGtinsTx(tx, input.itemId, [gtin], { requireChecksum: false }));
}

/** W-54: correct (or reset with null) the product family of an item; applies to all its pairs. */
export async function setItemFamily(db: WarehouseDb, itemId: string, family: string | null): Promise<{ itemId: string; productFamily: string | null }> {
  assertWritesEnabled();
  const value = String(family ?? "").trim().toUpperCase() || null;
  if (value && !isProductFamily(value)) throw invalid("Type d'article inconnu.");
  await withTx(db, async (tx) => {
    const n = await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseItem" SET "productFamily" = ${value}, "updatedAt" = now() WHERE "id" = ${itemId}`);
    if (!n) throw notFound("Article", { itemId });
    const sites = await tx.$queryRaw<{ siteId: string }[]>(Prisma.sql`
      SELECT DISTINCT t."siteId" FROM "WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId"
      WHERE u."itemId" = ${itemId} AND t."status" = 'RESERVED'`);
    for (const s of sites) await releaseWrongFamilyReservationsTx(tx, s.siteId);
  });
  return { itemId, productFamily: value };
}
