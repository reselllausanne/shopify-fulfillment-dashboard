/**
 * Galaxus listing identity alias.
 *
 * When a SupplierVariant GTIN/providerKey is remapped, the product file (GalaxusFeedMasterSnapshot)
 * follows the current code at its next build and drops the old one; Galaxus then empties the old record.
 * Stock/offer must go out under the code that carries the product sheet: a price sent under a code without
 * a sheet reaches an empty record and the product is invisible (2026-12-30: 1,733 StockX products).
 * The old code is only used until the current one has its sheet.
 */
import { prisma } from "@/app/lib/prisma";
import { loadMasterSnapshotKeySet } from "@/galaxus/exports/gtinElection";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";

export type GalaxusListingIdentity = {
  supplierVariantId: string;
  /** Key that carries the product sheet — use in stock/offer ProviderKey. */
  listingProviderKey: string;
  /** GTIN embedded in listingProviderKey (digits after PREFIX_). */
  listingGtin: string | null;
  /** Current catalog providerKey (may differ after remap). */
  currentProviderKey: string | null;
  /** True when listing key ≠ current catalog key. */
  isAlias: boolean;
};

function gtinFromProviderKey(providerKey: string | null | undefined): string | null {
  const raw = String(providerKey ?? "").trim();
  const idx = raw.indexOf("_");
  if (idx <= 0) return null;
  const gtin = raw.slice(idx + 1).replace(/\D/g, "");
  return gtin.length >= 8 ? gtin : null;
}

/**
 * Pick listing ProviderKey for one SV among its Galaxus CLS rows: the current catalog key, unless it has no
 * product sheet yet while an older key of the same variant still has one.
 * `masterProviderKeys` = keys with a product sheet that belongs to this variant.
 */
export function pickGalaxusListingProviderKey(input: {
  currentProviderKey: string | null | undefined;
  clsProviderKeys: string[];
  masterProviderKeys: ReadonlySet<string>;
}): string | null {
  const current = String(input.currentProviderKey ?? "").trim() || null;
  const clsKeys = Array.from(
    new Set(input.clsProviderKeys.map((k) => String(k ?? "").trim()).filter(Boolean))
  );
  if (current && input.masterProviderKeys.has(current)) return current;
  const withSheet = clsKeys.find((k) => input.masterProviderKeys.has(k));
  return withSheet ?? current ?? clsKeys[0] ?? null;
}

/**
 * Product-sheet keys usable for the variants that have a Galaxus key other than their current one.
 * An old key can have become the code of another size (StockX barcode corrections): its sheet then describes
 * that other size, so it never counts for this variant.
 */
async function loadSheetKeysForRemappedVariants(
  currentBySv: ReadonlyMap<string, string | null>,
  clsBySv: ReadonlyMap<string, string[]>
): Promise<Set<string>> {
  const remapped = Array.from(clsBySv.entries()).filter(([svId, keys]) =>
    keys.some((key) => key !== currentBySv.get(svId))
  );
  if (remapped.length === 0) return new Set();

  const currentKeys = remapped
    .map(([svId]) => currentBySv.get(svId))
    .filter((key): key is string => Boolean(key));
  const sheets = await loadMasterSnapshotKeySet(currentKeys);

  const svIdByOldKey = new Map<string, string>();
  for (const [svId, keys] of remapped) {
    const current = currentBySv.get(svId);
    if (current && sheets.has(current)) continue;
    for (const key of keys) if (key !== current) svIdByOldKey.set(key, svId);
  }
  const oldSheets = Array.from(await loadMasterSnapshotKeySet(svIdByOldKey.keys()));
  const takenByOther = new Set<string>();
  for (let i = 0; i < oldSheets.length; i += CLS_CHUNK_SIZE) {
    const owners: Array<{ supplierVariantId: string; providerKey: string }> = await (
      prisma as any
    ).supplierVariant.findMany({
      where: { providerKey: { in: oldSheets.slice(i, i + CLS_CHUNK_SIZE) } },
      select: { supplierVariantId: true, providerKey: true },
    });
    for (const owner of owners) {
      if (owner.supplierVariantId !== svIdByOldKey.get(owner.providerKey)) takenByOther.add(owner.providerKey);
    }
  }
  for (const key of oldSheets) if (!takenByOther.has(key)) sheets.add(key);
  return sheets;
}

export function buildGalaxusListingIdentity(input: {
  supplierVariantId: string;
  currentProviderKey: string | null | undefined;
  listingProviderKey: string | null | undefined;
}): GalaxusListingIdentity | null {
  const svId = String(input.supplierVariantId ?? "").trim();
  const current = String(input.currentProviderKey ?? "").trim() || null;
  const listing = String(input.listingProviderKey ?? "").trim() || current;
  if (!svId || !listing) return null;
  return {
    supplierVariantId: svId,
    listingProviderKey: listing,
    listingGtin: gtinFromProviderKey(listing),
    currentProviderKey: current,
    isAlias: Boolean(current && listing !== current),
  };
}

export type GalaxusClsRow = {
  supplierVariantId: string;
  providerKey: string;
  createdAt: Date;
  status: string;
};

/** Above this many supplier variants, one paginated pass over CLS beats ~N/5000 random IN lookups. */
export const CLS_FULL_SCAN_THRESHOLD = 50_000;
const CLS_CHUNK_SIZE = 5000;
/**
 * Non-archived GALAXUS CLS rows for the given supplier variants, oldest first.
 *
 * Small sets: chunked IN lookups (bind-var limit 32767).
 * Catalog-scale sets (~1M SVs): the IN approach is ~200 random-IO lookups into a 2.8M-row table
 * (~11 min `listingAlias` phase on an IO-bound DB). CLS GALAXUS holds only ~860k rows, so one
 * sequential scan filtered in memory returns the identical rows.
 */
export async function loadGalaxusClsRowsForSupplierVariants(
  svIds: string[]
): Promise<GalaxusClsRow[]> {
  const select = { supplierVariantId: true, providerKey: true, createdAt: true, status: true };
  const model = (prisma as any).channelListingState;

  if (svIds.length <= CLS_FULL_SCAN_THRESHOLD) {
    const rows: GalaxusClsRow[] = [];
    for (let offset = 0; offset < svIds.length; offset += CLS_CHUNK_SIZE) {
      const chunk = svIds.slice(offset, offset + CLS_CHUNK_SIZE);
      const batch = await model.findMany({
        where: { channel: "GALAXUS", supplierVariantId: { in: chunk }, archivedAt: null },
        select,
        orderBy: { createdAt: "asc" },
      });
      rows.push(...batch);
    }
    return rows;
  }

  // One unordered query = one sequential heap scan (id-ordered pagination over uuid ids is
  // random heap IO: measured ~5s per 20k rows). ~860k narrow rows fit comfortably in memory.
  const wanted = new Set(svIds);
  const all: GalaxusClsRow[] = await model.findMany({
    where: { channel: "GALAXUS", archivedAt: null },
    select,
  });
  const rows = all.filter((row) => wanted.has(row.supplierVariantId));
  rows.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  return rows;
}

/**
 * Batch-resolve Galaxus listing identities for export/order paths.
 */
export async function loadGalaxusListingIdentities(
  rows: Array<{ supplierVariantId?: string | null; providerKey?: string | null }>
): Promise<Map<string, GalaxusListingIdentity>> {
  const bySv = new Map<string, string | null>();
  for (const row of rows) {
    const svId = String(row?.supplierVariantId ?? "").trim();
    if (!svId || bySv.has(svId)) continue;
    bySv.set(svId, String(row?.providerKey ?? "").trim() || null);
  }
  if (bySv.size === 0) return new Map();

  const svIds = Array.from(bySv.keys());
  // Postgres prepared-statement bind limit is 32767 — one bind var per IN value.
  // At catalog scale (NER ~1M SVs) a single findMany blows the limit, which is
  // what killed every stock/offer push. Chunk the IN list like every other
  // large export loader (availableStock / evidenceStock use the same pattern).
  const clsRows = await loadGalaxusClsRowsForSupplierVariants(svIds);

  const clsBySv = new Map<string, string[]>();
  for (const row of clsRows as Array<{ supplierVariantId: string; providerKey: string }>) {
    const svId = String(row.supplierVariantId ?? "").trim();
    const pk = String(row.providerKey ?? "").trim();
    if (!svId || !pk) continue;
    const list = clsBySv.get(svId) ?? [];
    if (!list.includes(pk)) list.push(pk);
    clsBySv.set(svId, list);
  }

  // Only remapped variants need a lookup: every other one goes out under its current key anyway.
  const masterKeys = await loadSheetKeysForRemappedVariants(bySv, clsBySv);

  const out = new Map<string, GalaxusListingIdentity>();
  for (const [svId, currentPk] of bySv.entries()) {
    const listingPk = pickGalaxusListingProviderKey({
      currentProviderKey: currentPk,
      clsProviderKeys: clsBySv.get(svId) ?? (currentPk ? [currentPk] : []),
      masterProviderKeys: masterKeys,
    });
    const identity = buildGalaxusListingIdentity({
      supplierVariantId: svId,
      currentProviderKey: currentPk,
      listingProviderKey: listingPk,
    });
    if (identity) out.set(svId, identity);
  }
  return out;
}

/**
 * Apply listing alias onto export candidates (stock/offer ProviderKey).
 * Dedupes when two catalog keys collapse onto one Galaxus listing key.
 * Returns superseded current keys that should get QuantityOnStock=0.
 */
export function applyListingAliasToCandidates<
  T extends { providerKey?: string; variant?: { supplierVariantId?: string | null } | null }
>(
  candidates: T[],
  identities: Map<string, GalaxusListingIdentity>
): { candidates: T[]; supersededProviderKeys: string[] } {
  const superseded = new Set<string>();
  const byListingKey = new Map<string, T>();

  for (const candidate of candidates) {
    const svId = String(candidate?.variant?.supplierVariantId ?? "").trim();
    const catalogKey = String(candidate?.providerKey ?? "").trim();
    const identity = svId ? identities.get(svId) : undefined;
    const listingKey = identity?.listingProviderKey || catalogKey;
    if (!listingKey) continue;

    if (identity?.isAlias && catalogKey && catalogKey !== listingKey) {
      superseded.add(catalogKey);
    }

    const next = { ...candidate, providerKey: listingKey };
    if (!byListingKey.has(listingKey)) {
      byListingKey.set(listingKey, next);
    }
  }

  return {
    candidates: Array.from(byListingKey.values()),
    supersededProviderKeys: Array.from(superseded),
  };
}

/** Resolve supplierVariantId for an order line GTIN/providerKey via Galaxus CLS alias. */
export async function resolveSupplierVariantIdFromGalaxusListingKey(input: {
  gtin?: string | null;
  providerKey?: string | null;
  supplierVariantId?: string | null;
}): Promise<string | null> {
  const svDirect = String(input.supplierVariantId ?? "").trim();
  if (svDirect) return svDirect;

  const keys: string[] = [];
  const pk = String(input.providerKey ?? "").trim();
  if (pk) keys.push(pk);
  const gtin = String(input.gtin ?? "").replace(/\D/g, "");
  if (gtin) {
    const built = buildProviderKey(gtin, "stx_placeholder");
    if (built) keys.push(built);
  }

  if (keys.length === 0 && !gtin) return null;

  const row = await (prisma as any).channelListingState.findFirst({
    where: {
      channel: "GALAXUS",
      archivedAt: null,
      OR: [
        ...(keys.length ? [{ providerKey: { in: keys } }] : []),
        ...(gtin ? [{ gtin }] : []),
      ],
    },
    select: { supplierVariantId: true },
    orderBy: { updatedAt: "desc" },
  });
  const svId = String(row?.supplierVariantId ?? "").trim();
  return svId || null;
}
