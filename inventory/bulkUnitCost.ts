import { resolveInStockFixedPrice } from "@/shopify/inventory/inStockFixedPrice";

/**
 * All-in purchase cost (CHF per unit) of stock bought in bulk, given by the owner on 2026-12-22.
 *
 * Only used when a sale has no recorded cost: a recorded cost always wins. This list never decides where a
 * pair comes from and never sets a price. Do not merge it with the fixed-price lanes of
 * `inStockFixedPrice.ts`: a rule there also links the sale to our stock and stops the StockX buy.
 */
export type BulkUnitCostRule = {
  label: string;
  costChf: number;
  gtins?: string[];
  title?: RegExp;
  excludeTitle?: RegExp;
  /** First sale day (ISO) the bulk stock could serve. */
  from?: string;
  /** Direct-delivery pairs of this model are still bought one by one on StockX. */
  warehouseOnly?: boolean;
};

const KIDS = /\b(kids|toddler|infant|gs|ps|td)\b/i;

export const BULK_UNIT_COST_RULES: BulkUnitCostRule[] = [
  {
    label: "UGG Lowmel",
    costChf: 100,
    title: /\bugg\b.*\blowmel\b/i,
    excludeTitle: KIDS,
    from: "2026-11-01",
    warehouseOnly: true,
  },
  {
    label: "UGG mini boots",
    costChf: 90,
    title: /\bugg classic (ultra )?mini( ii)?( platform)?( boot.*)?\s*(\(|$)/i,
    excludeTitle: new RegExp(`${KIDS.source}|dipper|curly|bailey|weather`, "i"),
    from: "2026-11-01",
    warehouseOnly: true,
  },
  // Galaxus names ("Crocs Classic Clog Lightning McQueen (45, 46)") miss the fixed-price lane title.
  { label: "Crocs Lightning McQueen", costChf: 35, title: /\bcrocs\b.*\blightning mcqueen\b/i },
  { label: "Nike basketball backpack black HM9965-010", costChf: 69, gtins: ["198480965312"] },
  {
    label: "Alo Yoga Iconic Shopper Tote Grey Tiedye",
    costChf: 69,
    gtins: ["884913527317"],
    from: "2026-11-01",
    warehouseOnly: true,
  },
  { label: "Nike Therma-FIT hood black", costChf: 10, gtins: ["887791072221"] },
];

export type BulkUnitCostInput = {
  title?: string | null;
  sku?: string | null;
  gtin?: string | null;
  soldAt?: Date | string | null;
  deliveryType?: string | null;
};

export function resolveBulkUnitCost(input: BulkUnitCostInput): { costChf: number; label: string } | null {
  const title = String(input.title ?? "").trim();
  const gtin = String(input.gtin ?? "").trim().replace(/^0+/, "");
  const sold = input.soldAt ? new Date(input.soldAt) : null;
  const soldDay = sold && !Number.isNaN(sold.getTime()) ? sold.toISOString().slice(0, 10) : null;
  const direct = /direct/i.test(String(input.deliveryType ?? ""));

  for (const rule of BULK_UNIT_COST_RULES) {
    const hit = (gtin && rule.gtins?.includes(gtin)) || (title && rule.title?.test(title));
    if (!hit || rule.excludeTitle?.test(title)) continue;
    if (rule.from && (!soldDay || soldDay < rule.from)) continue;
    if (rule.warehouseOnly && direct) continue;
    return { costChf: rule.costChf, label: rule.label };
  }
  const lane = resolveInStockFixedPrice({ title, sku: input.sku, gtin: gtin || null });
  return lane && lane.costChf > 0 ? { costChf: lane.costChf, label: lane.label } : null;
}

/** Sources that mean "our own stock" or "nothing linked yet". */
const BULK_SOURCES = new Set([null, "local_stock", "warehouse_shelf"]);

type ProcurementUnit = { source?: string | null; stockxAmount?: number | null };

/**
 * Cost of a sold line, completed with the bulk unit cost. Units with a recorded cost keep it. Units linked to
 * a StockX or manual buy whose amount is not known yet stay unknown: they are not bulk stock.
 */
export function completeLineCostWithBulk(params: {
  recordedCostChf: number | null;
  units: ProcurementUnit[];
  bulkUnitCostChf: number | null;
}): number | null {
  const recorded = params.recordedCostChf != null && params.recordedCostChf > 0 ? params.recordedCostChf : null;
  const bulk = params.bulkUnitCostChf;
  if (bulk == null || !(bulk > 0) || params.units.length === 0) return recorded;
  const known = params.units.filter((u) => Number(u.stockxAmount) > 0);
  // The line has a cost no unit explains (external buy, override): never add to it.
  if (recorded != null && known.length === 0) return recorded;
  const missing = params.units.filter(
    (u) => !(Number(u.stockxAmount) > 0) && BULK_SOURCES.has(u.source ?? null)
  ).length;
  return missing > 0 ? (recorded ?? 0) + missing * bulk : recorded;
}

type GalaxusLineFacts = {
  productName?: string | null;
  description?: string | null;
  gtin?: string | null;
  providerKey?: string | null;
  supplierPid?: string | null;
  supplierVariantId?: string | null;
};

/**
 * Bulk unit cost of a Galaxus line. Our own offers only (StockX channel or our shelf), never a partner's.
 * `isGalaxusStxSupplierLine` is not used for that: it leaves out the Crocs, which are our stock.
 */
export function galaxusLineBulkUnitCostChf(
  line: GalaxusLineFacts,
  order: { orderDate?: Date | string | null; deliveryType?: string | null } | null | undefined
): number | null {
  const own = [line.providerKey, line.supplierPid, line.supplierVariantId].some((key) =>
    /^(STX|WHS)(_|$)/i.test(String(key ?? "").trim())
  );
  if (!own) return null;
  return (
    resolveBulkUnitCost({
      title: line.productName ?? line.description,
      gtin: line.gtin,
      soldAt: order?.orderDate,
      deliveryType: order?.deliveryType,
    })?.costChf ?? null
  );
}
