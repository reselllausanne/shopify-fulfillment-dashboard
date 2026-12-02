import { prisma } from "@/app/lib/prisma";
import { decathlonListPriceFromSale } from "@/decathlon/exports/physicalLiquidationPricing";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";
import { loadWarehouseOfferIdentities, type WarehouseStxSibling } from "@/decathlon/mirakl/warehouseOfferIdentity";
import { resolveInStockFixedPrice } from "@/shopify/inventory/inStockFixedPrice";

const ELIGIBLE_MAPPING_STATUSES = ["MATCHED", "SUPPLIER_GTIN", "PARTNER_GTIN"] as const;
/** Physical liquidation ships ~48h — same leadtime band as THE warehouse. */
const PHYSICAL_LEADTIME_TO_SHIP = "2";
const OFFER_STATE = "11";

/** Only GTINs allowed on Decathlon. Nike Pro Therma-Fit Hood Black/White. */
export const DECATHLON_PHYSICAL_ALLOWLIST_GTINS = new Set<string>(["887791072221"]);

export type PhysicalLiquidationOfferRow = {
  providerKey: string;
  offerSku: string;
  gtin: string;
  supplierVariantId: string | null;
  stock: number;
  payoutSellChf: number;
  listPrice: string;
  priceSource: "manual_lock" | "shopify_listing" | "stx_srp" | "fixed_shelf";
  leadtimeToShip: string;
  state: string;
};

export type PhysicalLiquidationOfferBuildResult = {
  rows: PhysicalLiquidationOfferRow[];
  summary: {
    physicalGtins: number;
    built: number;
    skippedNoMapping: number;
    skippedNoPrice: number;
    skippedBadPrice: number;
  };
  skipped: Array<{ gtin: string; reason: string }>;
};

function toFinitePositive(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

type PriceHit = {
  payoutSellChf: number;
  source: "manual_lock" | "shopify_listing" | "stx_srp" | "fixed_shelf";
  supplierVariantId: string | null;
};

function warehouseSalePriceChf(input: {
  title: string;
  fixedSellChf: number | null;
  priceHit: PriceHit | null | undefined;
}): { saleChf: number; source: PriceHit["source"] } | null {
  const title = input.title;
  const hit = input.priceHit;
  if (/hyper\s?warm/i.test(title) && hit && hit.payoutSellChf > 0) {
    return { saleChf: hit.payoutSellChf, source: hit.source };
  }
  if (/crocs/i.test(title) && /mcqueen/i.test(title)) {
    if (hit?.source === "manual_lock" && hit.payoutSellChf > 0 && hit.payoutSellChf < 200) {
      return { saleChf: hit.payoutSellChf, source: "manual_lock" };
    }
    return { saleChf: 77, source: "manual_lock" };
  }
  if (input.fixedSellChf != null && input.fixedSellChf > 0) {
    return { saleChf: input.fixedSellChf, source: "fixed_shelf" };
  }
  if (!hit || hit.payoutSellChf <= 0) return null;
  return { saleChf: hit.payoutSellChf, source: hit.source };
}

function priceFromSibling(sibling: WarehouseStxSibling | null): PriceHit | null {
  if (!sibling) return null;
  if (sibling.manualLock && sibling.manualPrice != null && sibling.manualPrice > 0) {
    return {
      payoutSellChf: sibling.manualPrice,
      source: "manual_lock",
      supplierVariantId: sibling.supplierVariantId,
    };
  }
  if (sibling.suggestedRetail != null && sibling.suggestedRetail > 0) {
    return {
      payoutSellChf: sibling.suggestedRetail,
      source: "stx_srp",
      supplierVariantId: sibling.supplierVariantId,
    };
  }
  return null;
}

async function resolvePayoutSellByGtin(gtins: string[]): Promise<Map<string, PriceHit>> {
  const out = new Map<string, PriceHit>();
  if (gtins.length === 0) return out;

  const variants = await prisma.supplierVariant.findMany({
    where: { gtin: { in: gtins } },
    select: {
      supplierVariantId: true,
      gtin: true,
      manualLock: true,
      manualPrice: true,
    },
  });

  // Prefer stx_ locked liquidation sell; else any locked row for the GTIN.
  const byGtin = new Map<string, typeof variants>();
  for (const v of variants) {
    const gtin = String(v.gtin ?? "").trim();
    if (!gtin) continue;
    const list = byGtin.get(gtin) ?? [];
    list.push(v);
    byGtin.set(gtin, list);
  }

  for (const gtin of gtins) {
    const list = byGtin.get(gtin) ?? [];
    const stxLocked = list.find(
      (v) =>
        String(v.supplierVariantId).startsWith("stx_") &&
        v.manualLock &&
        toFinitePositive(v.manualPrice) != null
    );
    const anyLocked = list.find((v) => v.manualLock && toFinitePositive(v.manualPrice) != null);
    const hit = stxLocked ?? anyLocked;
    if (hit) {
      const payout = toFinitePositive(hit.manualPrice)!;
      out.set(gtin, {
        payoutSellChf: payout,
        source: "manual_lock",
        supplierVariantId: hit.supplierVariantId,
      });
    }
  }

  const missing = gtins.filter((g) => !out.has(g));
  if (missing.length === 0) return out;

  const listings = await prisma.channelListingState.findMany({
    where: {
      channel: "SHOPIFY",
      gtin: { in: missing },
      lastPushedPrice: { not: null },
    },
    select: {
      gtin: true,
      lastPushedPrice: true,
      supplierVariantId: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });

  for (const row of listings) {
    const gtin = String(row.gtin ?? "").trim();
    if (!gtin || out.has(gtin)) continue;
    const payout = toFinitePositive(row.lastPushedPrice);
    if (payout == null) continue;
    out.set(gtin, {
      payoutSellChf: payout,
      source: "shopify_listing",
      supplierVariantId: row.supplierVariantId ?? null,
    });
  }

  return out;
}

async function resolveOfferIdentityByGtin(
  gtins: string[],
  preferredSupplierVariantId: Map<string, string | null>
): Promise<
  Map<
    string,
    {
      providerKey: string;
      supplierVariantId: string | null;
    }
  >
> {
  const out = new Map<string, { providerKey: string; supplierVariantId: string | null }>();
  if (gtins.length === 0) return out;

  const mappings = await prisma.variantMapping.findMany({
    where: {
      gtin: { in: gtins },
      status: { in: [...ELIGIBLE_MAPPING_STATUSES] },
      providerKey: { not: null },
    },
    select: {
      gtin: true,
      providerKey: true,
      supplierVariantId: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });

  const byGtin = new Map<string, typeof mappings>();
  for (const m of mappings) {
    const gtin = String(m.gtin ?? "").trim();
    if (!gtin) continue;
    const list = byGtin.get(gtin) ?? [];
    list.push(m);
    byGtin.set(gtin, list);
  }

  for (const gtin of gtins) {
    const list = byGtin.get(gtin) ?? [];
    if (list.length === 0) continue;
    const preferred = preferredSupplierVariantId.get(gtin);
    const preferredHit =
      preferred != null
        ? list.find((m) => String(m.supplierVariantId ?? "") === preferred)
        : null;
    const stxHit = list.find((m) => String(m.supplierVariantId ?? "").startsWith("stx_"));
    const hit = preferredHit ?? stxHit ?? list[0];
    const supplierVariantId = String(hit.supplierVariantId ?? "").trim() || null;
    const built = buildProviderKey(gtin, supplierVariantId);
    const providerKey = built || String(hit.providerKey ?? "").trim();
    if (!providerKey) continue;
    out.set(gtin, { providerKey, supplierVariantId });
  }

  return out;
}

/**
 * Build full OF01 rows for GTINs stocked in Bussigny, Lab, or Rare (COLD BIEN).
 * Quantity = sum of stock across those locations only (Antica excluded).
 * Price: liquidation/website sell (target payout) grossed up for Decathlon fees.
 */
export async function buildPhysicalLiquidationOfferRows(params?: {
  limit?: number;
}): Promise<PhysicalLiquidationOfferBuildResult> {
  const warehouse = await loadWarehouseOfferIdentities();
  // 2026-11-30: Decathlon = Nike Pro Therma-Fit Hood only.
  let entries = [...warehouse.values()]
    .filter((entry) => DECATHLON_PHYSICAL_ALLOWLIST_GTINS.has(entry.offerGtin))
    .sort((a, b) => a.offerGtin.localeCompare(b.offerGtin));
  const physicalGtins = entries.reduce((sum, entry) => sum + entry.rawGtins.length, 0);
  if (params?.limit && Number.isFinite(params.limit) && params.limit > 0) {
    entries = entries.slice(0, Math.floor(params.limit));
  }

  const lookupGtins = [
    ...new Set(
      entries.flatMap((entry) => [entry.offerGtin, entry.sibling?.gtin].filter((gtin): gtin is string => Boolean(gtin)))
    ),
  ];
  const prices = await resolvePayoutSellByGtin(lookupGtins);
  const preferredSv = new Map<string, string | null>();
  for (const entry of entries) {
    const siblingId = entry.sibling?.supplierVariantId ?? null;
    const priced = prices.get(entry.offerGtin) ?? (entry.sibling ? prices.get(entry.sibling.gtin) : undefined);
    preferredSv.set(entry.offerGtin, siblingId ?? priced?.supplierVariantId ?? null);
  }
  const identities = await resolveOfferIdentityByGtin(
    entries.map((entry) => entry.offerGtin),
    preferredSv
  );
  const unnamed = entries.map((entry) => entry.offerGtin);
  const nameRows =
    unnamed.length > 0
      ? await prisma.supplierVariant.findMany({
          where: { gtin: { in: unnamed } },
          select: { gtin: true, supplierProductName: true },
        })
      : [];
  const titleByGtin = new Map<string, string>();
  for (const row of nameRows) {
    const gtin = String(row.gtin ?? "").trim();
    const title = String(row.supplierProductName ?? "").trim();
    if (gtin && title && !titleByGtin.has(gtin)) titleByGtin.set(gtin, title);
  }

  const rows: PhysicalLiquidationOfferRow[] = [];
  const skipped: Array<{ gtin: string; reason: string }> = [];
  let skippedNoMapping = 0;
  let skippedNoPrice = 0;
  let skippedBadPrice = 0;

  for (const entry of entries) {
    const gtin = entry.offerGtin;
    const qty = entry.qty;
    if (qty <= 0) continue;
    if (entry.skipOnitsuka) {
      skippedNoMapping += 1;
      skipped.push({ gtin, reason: "ONITSUKA" });
      continue;
    }

    const mapped = identities.get(gtin);
    const siblingKey = entry.sibling ? buildProviderKey(gtin, entry.sibling.supplierVariantId) : null;
    const identity = siblingKey
      ? { providerKey: siblingKey, supplierVariantId: entry.sibling?.supplierVariantId ?? null }
      : mapped;
    if (!identity?.providerKey) {
      skippedNoMapping += 1;
      skipped.push({ gtin, reason: "NO_MAPPING" });
      continue;
    }

    const title = entry.sibling?.name || titleByGtin.get(gtin) || "";
    const fixed = resolveInStockFixedPrice({
      title,
      sku: entry.sku,
    });
    const priceHit =
      prices.get(gtin) ??
      (entry.sibling ? prices.get(entry.sibling.gtin) : undefined) ??
      priceFromSibling(entry.sibling);
    const sale = warehouseSalePriceChf({ title, fixedSellChf: fixed?.sellChf ?? null, priceHit });
    if (!sale) {
      skippedNoPrice += 1;
      skipped.push({ gtin, reason: "NO_SELL_PRICE" });
      continue;
    }

    const list = decathlonListPriceFromSale(sale.saleChf);
    if (list == null || list <= 0) {
      skippedBadPrice += 1;
      skipped.push({ gtin, reason: "BAD_LIST_PRICE" });
      continue;
    }

    rows.push({
      providerKey: identity.providerKey,
      offerSku: identity.providerKey,
      gtin,
      supplierVariantId: identity.supplierVariantId,
      stock: qty,
      payoutSellChf: sale.saleChf,
      listPrice: list.toFixed(2),
      priceSource: sale.source,
      leadtimeToShip: PHYSICAL_LEADTIME_TO_SHIP,
      state: OFFER_STATE,
    });
  }

  return {
    rows,
    summary: {
      physicalGtins,
      built: rows.length,
      skippedNoMapping,
      skippedNoPrice,
      skippedBadPrice,
    },
    skipped,
  };
}
