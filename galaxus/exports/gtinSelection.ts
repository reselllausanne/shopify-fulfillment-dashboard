import { buildProviderKey, isValidProviderKeyWithGtin } from "@/galaxus/supplier/providerKey";
import { GALAXUS_PRICE_MODEL } from "@/galaxus/edi/config";
import { validateGtin } from "@/app/lib/normalize";
import { resolveGalaxusSellExVatForChannel } from "@/galaxus/exports/pricing";
import { bwzShipChfFromManualNote } from "@/app/lib/bwzParcel";
import { shouldOmitWelPokemonFromGalaxusFeed } from "@/galaxus/exports/welFeedOmit";
import { shouldOmitStxFromGalaxusFeed } from "@/galaxus/exports/stxFeedGate";
import { hasGalaxusPrimaryImage } from "@/galaxus/exports/variantImagePresence";
import { gtinCore } from "@/galaxus/exports/gtinElection";
import { resolveManualLockStock } from "@/inventory/manualLockStock";
import { isWarehouseSupplier } from "@/galaxus/exports/warehouseSupplier";

export type VariantCandidate = {
  mapping: any;
  variant: any;
  product: any;
  gtin: string;
  providerKey: string;
  sellPriceExVat: number;
  stock: number;
  updatedAt: Date;
  /** Our own warehouse row (WHS_): pairs on our shelf. */
  warehouse?: boolean;
};

function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object") {
    const str = String(value);
    const parsed = Number.parseFloat(str);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasPrimaryImage(variant?: Parameters<typeof hasGalaxusPrimaryImage>[0]): boolean {
  return hasGalaxusPrimaryImage(variant);
}

type CandidateExcludeReason =
  | "MISSING_GTIN"
  | "INVALID_GTIN"
  | "ENRICHMENT_PENDING"
  | "KICKDB_NOT_FOUND"
  | "MISSING_PRODUCT_NAME"
  | "MISSING_IMAGE"
  | "INVALID_PRICE"
  | "INVALID_PROVIDER_KEY"
  | "SUPPLIER_BLOCKED"
  | "WAREHOUSE_PRODUCT_PENDING"
  ;

type AccumulateOptions = {
  keyBy?: "gtin" | "providerKey";
  /**
   * Elect per GTIN-14 value (`198730461243` = `0198730461243`) instead of the exact string.
   * Stock + offer use it so one product never gets two live offers; master keeps per-spelling
   * winners so Galaxus knows every key a product can switch to.
   */
  normalizeGtinKey?: boolean;
  requireProductName?: boolean;
  requireImage?: boolean;
  /** Prefer candidates with stock > 0 over out-of-stock cheaper rows. */
  preferInStock?: boolean;
  /** Supplier prefixes that exist in `Partner` (lowercase), excluding logic handled inside pricing (e.g. `ner`). */
  galaxusPartnerKeysLower?: Set<string>;
  onExclude?: (payload: {
    reason: CandidateExcludeReason;
    supplierKey: string | null;
    mapping: any;
    variant: any;
  }) => void;
  /** Valid candidate that lost its GTIN to a better one (only multi-supplier GTINs call this). */
  onLoser?: (candidate: VariantCandidate) => void;
  /**
   * Stock and price files only: the warehouse ProviderKeys (WHS_) Galaxus already received in a product file. A WHS_
   * row not in it is left out of the election (the barcode keeps its other offers), so Galaxus never gets a stock or
   * price line for a product it does not know yet. Absent (product and specs files): every WHS_ row competes.
   */
  publishableWarehouseKeys?: ReadonlySet<string>;
  /**
   * StockX keys carrying our warehouse pairs (galaxus/exports/stxFeedGate `loadWarehouseCarriedStxKeys`): Galaxus gets
   * our price on them, so the StockX "mainstream brand over 500 CHF" rule does not drop them. Absent: the rule applies.
   */
  warehouseCarriedStxKeys?: ReadonlySet<string>;
};

function extractSupplierKey(supplierVariantId?: string | null): string | null {
  if (!supplierVariantId) return null;
  const raw = supplierVariantId.trim();
  const rawKey = raw.includes(":")
    ? raw.split(":")[0]
    : raw.includes("_")
      ? raw.split("_")[0]
      : raw;
  return rawKey ? rawKey.toLowerCase() : null;
}

/** Score fields only — Phase-2 master snap keeps ~2.3M of these, not full Prisma graphs. */
export type SlimGtinWinner = {
  mappingId: string;
  providerKey: string;
  gtin: string;
  sellPriceExVat: number;
  stock: number;
  updatedAtMs: number;
  warehouse?: boolean;
  /** Set by the heap-order scan: what the second reading of SupplierVariant needs to rebuild the mapping. */
  supplierVariantId?: string;
  productId?: string | null;
  mappingSupplierKey?: string | null;
  mappingProviderKey?: string | null;
};

type RankableCandidate = {
  sellPriceExVat: number;
  stock: number;
  updatedAtMs: number;
  warehouse?: boolean;
};

/**
 * A warehouse row (WHS_) carries stock only when no other catalogue row puts the barcode on Galaxus
 * (lib/warehouseCatalog): then it wins the barcode in every file, whatever the price, so the product, price and
 * stock files all speak of the same ProviderKey. Out of stock it gives way to any other row.
 */
const warehouseInStock = (c: RankableCandidate) => Boolean(c.warehouse) && c.stock > 0;

export function isBetterRankable(
  candidate: RankableCandidate,
  existing: RankableCandidate,
  preferInStock: boolean
): boolean {
  if (warehouseInStock(candidate) !== warehouseInStock(existing)) return warehouseInStock(candidate);
  // A warehouse row without pairs never takes a barcode from another row (it exists only to carry our pairs): the
  // other key stays, and the pairs that come back ride on it.
  const emptyWarehouse = (c: RankableCandidate) => Boolean(c.warehouse) && c.stock <= 0;
  if (emptyWarehouse(candidate) !== emptyWarehouse(existing)) return emptyWarehouse(existing);
  if (preferInStock) {
    const existingInStock = existing.stock > 0;
    const candidateInStock = candidate.stock > 0;
    if (candidateInStock && !existingInStock) return true;
    if (!candidateInStock && existingInStock) return false;
  }
  const priceDelta = candidate.sellPriceExVat - existing.sellPriceExVat;
  if (priceDelta < 0) return true;
  if (priceDelta > 0) return false;
  if (candidate.stock > existing.stock) return true;
  if (candidate.stock < existing.stock) return false;
  return candidate.updatedAtMs > existing.updatedAtMs;
}

function tryBuildVariantCandidate(
  mapping: any,
  options: AccumulateOptions | undefined,
  isMerchant: boolean,
  partnerKeysLower: Set<string>,
  requireProductName: boolean,
  requireImage: boolean
): VariantCandidate | null {
  const variant = mapping.supplierVariant ?? null;
  if (!variant) return null;
  const supplierKey =
    extractSupplierKey(variant?.supplierVariantId ?? mapping?.supplierVariantId ?? null) ??
    (mapping?.supplierKey ? String(mapping.supplierKey).trim().toLowerCase() : null) ??
    extractSupplierKey(variant?.providerKey ?? mapping?.providerKey ?? null);

  // TRM permanently blocked. GLD (Golden) is allowed — MOQ 3, DD=0, 15% landed pricing.
  if (supplierKey === "trm") {
    options?.onExclude?.({ reason: "SUPPLIER_BLOCKED", supplierKey, mapping, variant });
    return null;
  }

  // BAE stays in candidates so stock feed can emit QuantityOnStock=0 (delist).
  // Master/offer routes call isBaeFeedBlocked separately.
  if (
    shouldOmitWelPokemonFromGalaxusFeed({
      supplierKey,
      providerKey: variant?.providerKey ?? mapping?.providerKey,
      supplierVariantId: variant?.supplierVariantId ?? mapping?.supplierVariantId,
      title: variant?.supplierProductName,
      brand: variant?.supplierBrand,
      extraText: [
        mapping?.kickdbVariant?.product?.name,
        mapping?.kickdbVariant?.product?.brand,
      ]
        .filter(Boolean)
        .join(" "),
    })
  ) {
    options?.onExclude?.({
      reason: "SUPPLIER_BLOCKED",
      supplierKey: supplierKey ?? "wel",
      mapping,
      variant,
    });
    return null;
  }

  // STX feed gate — Tali policy (2026-09-09): hard cap CHF 10k, mainstream
  // brands > CHF 500 dropped, hand-curated aberrant overrides always dropped.
  // Focus + luxury/haute-couture (incl. Bearbrick / KAWS / Travis Scott) stay.
  {
    const gateProviderKey =
      variant?.providerKey ??
      mapping?.providerKey ??
      buildProviderKey(
        String(mapping?.gtin ?? variant?.gtin ?? "").trim(),
        variant?.supplierVariantId ?? mapping?.supplierVariantId
      );
    const stxGate = shouldOmitStxFromGalaxusFeed({
      supplierKey,
      providerKey: gateProviderKey,
      supplierVariantId: variant?.supplierVariantId ?? mapping?.supplierVariantId,
      supplierBrand: variant?.supplierBrand,
      price: variant?.price ?? null,
      warehouseCarriedKeys: options?.warehouseCarriedStxKeys,
    });
    if (stxGate.omit) {
      options?.onExclude?.({
        reason: "SUPPLIER_BLOCKED",
        supplierKey: supplierKey ?? "stx",
        mapping,
        variant,
      });
      return null;
    }
  }

  const gtin = String(mapping.gtin ?? variant?.gtin ?? "").trim();
  if (!gtin) {
    return null;
  }
  if (!validateGtin(gtin)) {
    options?.onExclude?.({
      reason: "INVALID_GTIN",
      supplierKey,
      mapping,
      variant,
    });
    return null;
  }

  const productName = variant?.supplierProductName ?? null;
  if (requireProductName && !productName) {
    options?.onExclude?.({
      reason: "MISSING_PRODUCT_NAME",
      supplierKey,
      mapping,
      variant,
    });
    return null;
  }

  const product = mapping.kickdbVariant?.product ?? null;
  if (requireImage && !hasPrimaryImage(variant)) {
    options?.onExclude?.({
      reason: "MISSING_IMAGE",
      supplierKey,
      mapping,
      variant,
    });
    return null;
  }

  const buyPrice = parseNumber(variant?.price);
  if (!buyPrice || buyPrice <= 0) {
    options?.onExclude?.({
      reason: "INVALID_PRICE",
      supplierKey,
      mapping,
      variant,
    });
    return null;
  }

  let sellPriceExVat = buyPrice;
  if (!isMerchant) {
    const bwzShip =
      String(supplierKey ?? "").toLowerCase() === "bwz"
        ? bwzShipChfFromManualNote(variant?.manualNote)
        : null;
    sellPriceExVat = resolveGalaxusSellExVatForChannel(buyPrice, supplierKey, partnerKeysLower, {
      deliveryType: variant?.deliveryType ?? null,
      shippingPerPairChf: bwzShip,
    });
  }

  // Rank with the stock the feed will actually publish. A manual lock with manualStock=0
  // (e.g. the 2026-11-02 NER delist, ~1 500 rows) used to win the GTIN on its raw supplier
  // stock, then get zeroed at publish time — the in-stock StockX sibling was never re-elected
  // and the GTIN went dark on Galaxus.
  const rawStock = Number.parseInt(String(variant?.stock ?? 0), 10);
  const lockedStock = resolveManualLockStock({
    manualLock: variant?.manualLock,
    manualStock: variant?.manualStock,
    supplierVariantId: variant?.supplierVariantId ?? mapping?.supplierVariantId ?? null,
    providerKey: variant?.providerKey ?? mapping?.providerKey ?? null,
  });
  const stock = lockedStock !== null ? lockedStock : rawStock;
  const updatedAt = new Date(variant?.updatedAt ?? mapping.updatedAt ?? Date.now());

  const providerKey = buildProviderKey(gtin, variant?.supplierVariantId);
  if (!providerKey || !isValidProviderKeyWithGtin(providerKey)) {
    options?.onExclude?.({
      reason: "INVALID_PROVIDER_KEY",
      supplierKey,
      mapping,
      variant,
    });
    return null;
  }
  const warehouse = isWarehouseSupplier({ supplierKey, supplierVariantId: variant?.supplierVariantId, providerKey });
  if (warehouse && options?.publishableWarehouseKeys && !options.publishableWarehouseKeys.has(providerKey)) {
    options?.onExclude?.({ reason: "WAREHOUSE_PRODUCT_PENDING", supplierKey, mapping, variant });
    return null;
  }

  return {
    mapping,
    variant,
    product,
    gtin,
    providerKey,
    sellPriceExVat,
    stock: Number.isFinite(stock) ? stock : 0,
    updatedAt,
    ...(warehouse ? { warehouse: true } : {}),
  };
}

export function accumulateBestCandidates(
  mappings: any[],
  bestByGtin: Map<string, VariantCandidate>,
  options?: AccumulateOptions
) {
  const isMerchant = GALAXUS_PRICE_MODEL === "merchant";
  const keyBy = options?.keyBy ?? "gtin";
  const requireProductName = options?.requireProductName !== false;
  const requireImage = options?.requireImage !== false;
  const preferInStock = options?.preferInStock === true;
  const partnerKeysLower = options?.galaxusPartnerKeysLower ?? new Set<string>();

  for (const mapping of mappings) {
    const candidate = tryBuildVariantCandidate(
      mapping,
      options,
      isMerchant,
      partnerKeysLower,
      requireProductName,
      requireImage
    );
    if (!candidate) continue;

    const mapKey =
      keyBy === "providerKey"
        ? candidate.providerKey
        : options?.normalizeGtinKey
          ? gtinCore(candidate.gtin) ?? candidate.gtin
          : candidate.gtin;
    const existing = bestByGtin.get(mapKey);
    if (!existing) {
      bestByGtin.set(mapKey, candidate);
      continue;
    }

    if (
      isBetterRankable(
        rankableOf(candidate),
        rankableOf(existing),
        preferInStock
      )
    ) {
      bestByGtin.set(mapKey, candidate);
      options?.onLoser?.(existing);
    } else {
      options?.onLoser?.(candidate);
    }
  }

  return bestByGtin;
}

/**
 * Same GTIN winner rules as accumulateBestCandidates, but only keeps mappingId +
 * score fields. Peak for ~2.3M GTINs stays hundreds of MB, not multi-GB Prisma graphs.
 */
export function accumulateSlimGtinWinners(
  mappings: any[],
  bestByGtin: Map<string, SlimGtinWinner>,
  options?: AccumulateOptions
) {
  const isMerchant = GALAXUS_PRICE_MODEL === "merchant";
  const requireProductName = options?.requireProductName !== false;
  const requireImage = options?.requireImage !== false;
  const preferInStock = options?.preferInStock === true;
  const partnerKeysLower = options?.galaxusPartnerKeysLower ?? new Set<string>();

  for (const mapping of mappings) {
    const mappingId = String(mapping?.id ?? "").trim();
    if (!mappingId) continue;
    const candidate = tryBuildVariantCandidate(
      mapping,
      options,
      isMerchant,
      partnerKeysLower,
      requireProductName,
      requireImage
    );
    if (!candidate) continue;

    const slim: SlimGtinWinner = {
      mappingId,
      providerKey: candidate.providerKey,
      gtin: candidate.gtin,
      sellPriceExVat: candidate.sellPriceExVat,
      stock: candidate.stock,
      updatedAtMs: candidate.updatedAt.getTime(),
      ...(candidate.warehouse ? { warehouse: true } : {}),
    };
    const existing = bestByGtin.get(candidate.gtin);
    if (!existing) {
      bestByGtin.set(candidate.gtin, slim);
      continue;
    }
    if (isBetterRankable(slim, existing, preferInStock)) {
      bestByGtin.set(candidate.gtin, slim);
    }
  }

  return bestByGtin;
}

/**
 * accumulateSlimGtinWinners for pages that come in any order (heap scan). Ties keep the first candidate of an
 * `id DESC` scan there, so a contested barcode keeps all its candidates and is decided in that order at the end.
 */
export function createSlimGtinElection(options?: AccumulateOptions) {
  const isMerchant = GALAXUS_PRICE_MODEL === "merchant";
  const requireProductName = options?.requireProductName !== false;
  const requireImage = options?.requireImage !== false;
  const preferInStock = options?.preferInStock === true;
  const partnerKeysLower = options?.galaxusPartnerKeysLower ?? new Set<string>();
  const byGtin = new Map<string, SlimGtinWinner | SlimGtinWinner[]>();
  return {
    get size() {
      return byGtin.size;
    },
    add(mappings: any[]) {
      for (const mapping of mappings) {
        const mappingId = String(mapping?.id ?? "").trim();
        if (!mappingId) continue;
        const candidate = tryBuildVariantCandidate(mapping, options, isMerchant, partnerKeysLower, requireProductName, requireImage);
        if (!candidate) continue;
        const slim: SlimGtinWinner = {
          mappingId,
          providerKey: candidate.providerKey,
          gtin: candidate.gtin,
          sellPriceExVat: candidate.sellPriceExVat,
          stock: candidate.stock,
          updatedAtMs: candidate.updatedAt.getTime(),
          ...(candidate.warehouse ? { warehouse: true } : {}),
          supplierVariantId: mapping.supplierVariantId,
          productId: mapping.kickdbVariant?.product?.id ?? null,
          mappingSupplierKey: mapping.supplierKey ?? null,
          mappingProviderKey: mapping.providerKey ?? null,
        };
        const existing = byGtin.get(slim.gtin);
        if (!existing) byGtin.set(slim.gtin, slim);
        else if (Array.isArray(existing)) existing.push(slim);
        else byGtin.set(slim.gtin, [existing, slim]);
      }
    },
    finish(): Map<string, SlimGtinWinner> {
      for (const [gtin, group] of byGtin) {
        if (!Array.isArray(group)) continue;
        group.sort((a, b) => compareMappingIdDesc(a.mappingId, b.mappingId));
        let winner = group[0]!;
        for (const candidate of group) if (isBetterRankable(candidate, winner, preferInStock)) winner = candidate;
        byGtin.set(gtin, winner);
      }
      return byGtin as Map<string, SlimGtinWinner>;
    },
  };
}

export type GtinElection = {
  /** Feed any page of mappings, in any order. */
  add(mappings: any[]): void;
  /** Winners per GTIN key, in the same Map order as an `id DESC` scan through accumulateBestCandidates. */
  finish(): Map<string, VariantCandidate>;
};

function candidateMappingId(candidate: VariantCandidate): string {
  return String(candidate?.mapping?.id ?? "");
}

/** `ORDER BY id DESC` for canonical lowercase UUID ids (what VariantMapping.id holds). */
function compareMappingIdDesc(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

function rankableOf(candidate: VariantCandidate): RankableCandidate {
  return {
    sellPriceExVat: candidate.sellPriceExVat,
    stock: candidate.stock,
    updatedAtMs: candidate.updatedAt.getTime(),
    warehouse: Boolean(candidate.warehouse),
  };
}

/**
 * Same election as accumulateBestCandidates, but the pages may arrive in ANY order
 * (the heap-order feed scan reads SupplierVariant physically, not by mapping id).
 *
 * accumulateBestCandidates is order dependent in three ways: full ties keep the first
 * candidate seen, the Map keeps first-seen key order (= CSV row order), and onLoser
 * fires in scan order. To stay byte-identical with the historical `ORDER BY id DESC`
 * scan, every valid candidate of a contested key is kept (only ~5 % of keys have more
 * than one) and finish() replays each key in id-desc order, emits keys by their highest
 * candidate id, and fires onLoser in the order the id-desc scan would have.
 */
export function createOrderIndependentGtinElection(options?: AccumulateOptions): GtinElection {
  const isMerchant = GALAXUS_PRICE_MODEL === "merchant";
  const keyBy = options?.keyBy ?? "gtin";
  const requireProductName = options?.requireProductName !== false;
  const requireImage = options?.requireImage !== false;
  const preferInStock = options?.preferInStock === true;
  const partnerKeysLower = options?.galaxusPartnerKeysLower ?? new Set<string>();
  const byKey = new Map<string, VariantCandidate | VariantCandidate[]>();

  return {
    add(mappings: any[]) {
      for (const mapping of mappings) {
        const candidate = tryBuildVariantCandidate(
          mapping,
          options,
          isMerchant,
          partnerKeysLower,
          requireProductName,
          requireImage
        );
        if (!candidate) continue;
        const mapKey =
          keyBy === "providerKey"
            ? candidate.providerKey
            : options?.normalizeGtinKey
              ? gtinCore(candidate.gtin) ?? candidate.gtin
              : candidate.gtin;
        const existing = byKey.get(mapKey);
        if (!existing) byKey.set(mapKey, candidate);
        else if (Array.isArray(existing)) existing.push(candidate);
        else byKey.set(mapKey, [existing, candidate]);
      }
    },
    finish() {
      const keys: string[] = [];
      const groups: Array<VariantCandidate | VariantCandidate[]> = [];
      for (const [key, group] of byKey) {
        if (Array.isArray(group)) {
          group.sort((a, b) => compareMappingIdDesc(candidateMappingId(a), candidateMappingId(b)));
        }
        keys.push(key);
        groups.push(group);
      }
      byKey.clear();

      // A key enters the Map when its first valid candidate is scanned = its highest mapping id.
      const firstId = (index: number): string => {
        const group = groups[index];
        return candidateMappingId(Array.isArray(group) ? group[0] : group);
      };
      const order = new Uint32Array(keys.length);
      for (let i = 0; i < order.length; i += 1) order[i] = i;
      order.sort((a, b) => compareMappingIdDesc(firstId(a), firstId(b)));

      const best = new Map<string, VariantCandidate>();
      const loserEvents: Array<{ atId: string; loser: VariantCandidate }> = [];
      for (let n = 0; n < order.length; n += 1) {
        const index = order[n];
        const group = groups[index];
        if (!Array.isArray(group)) {
          best.set(keys[index], group);
          continue;
        }
        let winner = group[0];
        for (let j = 1; j < group.length; j += 1) {
          const candidate = group[j];
          const atId = candidateMappingId(candidate);
          if (isBetterRankable(rankableOf(candidate), rankableOf(winner), preferInStock)) {
            loserEvents.push({ atId, loser: winner });
            winner = candidate;
          } else {
            loserEvents.push({ atId, loser: candidate });
          }
        }
        best.set(keys[index], winner);
      }

      if (options?.onLoser && loserEvents.length > 0) {
        // One event per scanned candidate, so the scan position (its id) orders them.
        loserEvents.sort((a, b) => compareMappingIdDesc(a.atId, b.atId));
        for (const event of loserEvents) options.onLoser(event.loser);
      }
      return best;
    },
  };
}

export function filterExportCandidates<
  T extends { gtin?: string | null; providerKey?: string; variant?: any; mapping?: any }
>(candidates: T[]) {
  const valid: T[] = [];
  const invalidSupplierVariantIds: string[] = [];
  for (const candidate of candidates) {
    const gtin = String(candidate?.gtin ?? candidate?.mapping?.gtin ?? "").trim();
    if (!validateGtin(gtin)) {
      continue;
    }
    const supplierVariantId =
      candidate?.variant?.supplierVariantId ?? candidate?.mapping?.supplierVariantId ?? null;
    const expectedProviderKey = buildProviderKey(gtin, supplierVariantId);
    if (!expectedProviderKey || candidate?.providerKey !== expectedProviderKey) {
      if (supplierVariantId) invalidSupplierVariantIds.push(String(supplierVariantId));
      continue;
    }
    valid.push(candidate);
  }
  return { valid, invalidSupplierVariantIds };
}
