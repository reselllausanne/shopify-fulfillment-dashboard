import { prisma } from "@/app/lib/prisma";
import { stockxRowAlone } from "@/pckt/goatPrices";
import { galaxusUnitNetRevenueChf } from "@/galaxus/orders/margin";
import {
  galaxusLineWarehouseStockHint,
  isGalaxusStxSupplierLine,
} from "@/galaxus/warehouse/lineInventorySource";
import { chooseGalaxusDesiredLane } from "@/lib/stockxAutoCheckout/galaxusLanePolicy";
import {
  desiredLaneForExpressShelfOrder,
  findExpressShelfLock,
} from "@/galaxus/stx/expressShelfLock";
import { isNeverBuyStockx, NEVER_BUY_STOCKX_REASON } from "@/lib/stockxAutoCheckout/neverBuyStockx";
import type { StockxDesiredLane } from "@/lib/stockxAutoCheckout/types";
import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";
import { stockxStatusNotTerminalWhere } from "@/lib/stockxBuyer/terminalStatus";
import { euSizeNumber, euSizesDiffer, kickdbSizeVerdict } from "@/lib/stockxAutoCheckout/kickdbSizeUs";

/** Reason when the barcode's StockX size and the size Galaxus sold disagree and the chart cannot settle it. */
export const SIZE_CONFLICT_REASON = "size_conflict";

/**
 * Pure. True when the EU size StockX/KickDB attaches to the barcode is not the EU size Galaxus
 * sold. Both must be real EU numbers (16+): US numbers in an EU column (NB 9060) never count.
 * 2026-12-26: StockX put 194500874961 (Nike: AF1 '07 EU 44) on EU 40, and 7 pairs were bought in
 * 40 for orders in 44. Galaxus and Nike agree with each other; the sold size wins.
 */
export function codeSizeDisagrees(codeEu: string | null | undefined, soldEu: string | null | undefined): boolean {
  return euSizesDiffer(codeEu, soldEu);
}

/**
 * Pure. One barcode can sit on two sizes of the same shoe ("197634742465" on EU 41 1/3 and
 * "0197634742465" on EU 43 1/3, order 219329350 on 2026-12-30; 1,346 barcodes that day). The row of the
 * size Galaxus sold comes first, then the row with the barcode written exactly as sold, then the first one.
 */
export function pickRowForSoldSize<T extends { gtin?: string | null; sizeEu?: string | null }>(
  rows: T[],
  sold: { gtin: string; sizeEu: string | null }
): T | null {
  const want = euSizeNumber(sold.sizeEu);
  const sameSize = want == null ? [] : rows.filter((r) => euSizeNumber(r.sizeEu) != null && !euSizesDiffer(r.sizeEu, sold.sizeEu));
  const pool = sameSize.length ? sameSize : rows;
  return pool.find((r) => r.gtin === sold.gtin) ?? pool[0] ?? null;
}

/** StockX ?size= token from a chart verdict, written so the checkout reads it back unchanged. */
export function labelFromChartToken(us: string): string {
  return /[CTY]$/i.test(us) ? `US ${us.toUpperCase()}` : us;
}

/** Reason when the pair is already in our own stock (warehouse mirror, local lot). */
export const LOCAL_STOCK_REASON = "local_stock";

const STX_PREFIX = "stx_";

export type GalaxusBuyCandidate = {
  galaxusOrderId: string;
  galaxusOrderDbId: string;
  orderDate: Date | null;
  lineId: string;
  lineNumber: number | null;
  gtin: string | null;
  providerKey: string | null;
  productName: string;
  sizeEU: string;
  sellChf: number;
  slug: string;
  styleId: string | null;
  expressBuyChf: number | null;
  standardBuyChf: number | null;
  /** Hint from DB prices (live checkout still uses galaxus_express_first). */
  desiredLaneHint: StockxDesiredLane;
  supplierVariantId: string | null;
  /** KickDB variant size label ("US W 8", "US M 7"). Exact StockX size token when present. */
  sizeUsLabel?: string | null;
};

/** Galaxus GTIN may drop leading zeros (EAN-13 vs 12/14 digits). Try every padded form. */
export function gtinLookupVariants(gtin: string): string[] {
  const digits = String(gtin ?? "").replace(/\D/g, "");
  if (!digits) return [gtin];
  const bare = digits.replace(/^0+/, "") || digits;
  return Array.from(new Set([gtin, digits, bare, bare.padStart(12, "0"), bare.padStart(13, "0"), bare.padStart(14, "0")]));
}

/** Lowercase words only; trailing "(43)" size removed. */
export function normalizeProductTitle(raw: string): string {
  return String(raw ?? "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Galaxus title equals StockX product name. Galaxus may repeat the brand
 * ("Li Ning Li-Ning Way of Wade …"). Exact words only, no fuzzy match.
 */
export function galaxusTitleMatchesProductName(title: string, productName: string): boolean {
  const t = normalizeProductTitle(title);
  const n = normalizeProductTitle(productName);
  if (!t || !n) return false;
  if (t === n) return true;
  if (!t.endsWith(` ${n}`)) return false;
  const prefix = t.slice(0, t.length - n.length - 1);
  // Doubled brand ("li ning li ning way of wade …") or one/two extra brand words Galaxus adds
  // ("asics onitsuka tiger …" vs StockX "Onitsuka Tiger …"). The rest must match exactly.
  return n.startsWith(`${prefix} `) || prefix.split(" ").length <= 2;
}

/**
 * Pure. The words that preselect StockX names for a Galaxus title. The first two words may be a brand Galaxus adds
 * and StockX does not write ("ASICS Onitsuka Tiger Mexico 66 …"): asking for "asics" found nothing, and the pair of
 * order 212288632 was never bought (2026-12-30).
 */
export function titleSearchWords(title: string): string[] {
  const pick = (words: string[]) =>
    Array.from(new Set(words.filter((w) => w.length >= 4)))
      .sort((a, b) => b.length - a.length)
      .slice(0, 4);
  const words = normalizeProductTitle(title).split(" ");
  const tail = pick(words.slice(2));
  return tail.length >= 2 ? tail : pick(words);
}

async function resolveSlugByTitle(title: string): Promise<{ urlKey: string; styleId: string | null } | null> {
  const norm = normalizeProductTitle(title);
  if (norm.length < 12) return null;
  const tokens = titleSearchWords(title);
  if (tokens.length < 2) return null;
  const rows = await prisma.kickDBProduct
    .findMany({
      where: {
        urlKey: { not: null },
        AND: tokens.map((w) => ({ name: { contains: w, mode: "insensitive" as const } })),
      },
      select: { urlKey: true, styleId: true, name: true },
      take: 200,
    })
    .catch(() => []);
  const hits = rows.filter((r) => r.urlKey && galaxusTitleMatchesProductName(title, String(r.name ?? "")));
  const keys = new Set(hits.map((h) => h.urlKey!.trim()));
  if (keys.size !== 1) return null;
  const h = hits[0]!;
  return { urlKey: h.urlKey!.trim(), styleId: h.styleId?.trim() || null };
}

/** True for OS / O/S / One size / onesize tokens (skate-deck / plush / LEGO class). */
export function isGalaxusOneSizeToken(raw: string): boolean {
  return /^(os|o\/s|one[\s-]*size|onesize)$/i.test(String(raw ?? "").trim());
}

/** Size from "Title (44.5)" / "Title (EU 44)" / line.size / One size. */
export function sizeEuFromGalaxusLine(line: {
  size?: string | null;
  productName?: string | null;
  description?: string | null;
}): string | null {
  const rawSize = String(line.size ?? "").trim();
  if (rawSize) {
    if (isGalaxusOneSizeToken(rawSize)) return "OS";
    return rawSize.replace(/^EU\s*/i, "").trim() || null;
  }
  const title = `${line.productName ?? ""} ${line.description ?? ""}`;
  // Explicit one-size wording in title/description (Arc'teryx "One size", etc.).
  if (
    /\b(?:one[\s-]*size|onesize|o\/s)\b/i.test(title) ||
    /\(\s*(?:os|o\/s|one[\s-]*size|onesize)\s*\)/i.test(title)
  ) {
    return "OS";
  }
  const m =
    title.match(/\(\s*EU\s*([0-9]+(?:[.,][0-9]+)?(?:\s+[12]\/3)?)\s*\)/i) ||
    title.match(/\(\s*([0-9]+(?:[.,][0-9]+)?(?:\s+[12]\/3)?)\s*\)\s*$/) ||
    title.match(/\(\s*([0-9]+(?:[.,][0-9]+)?(?:\s+[12]\/3)?)\s*\)/);
  if (!m?.[1]) return null;
  return m[1].replace(",", ".").replace(/\s+/g, " ").trim();
}

/**
 * After slug resolve: empty size → OS (LEGO / Jellycat / skate deck / collectibles).
 * Never fail size_unresolved once the product slug is known.
 */
export function galaxusBuySizeEuOrOs(parsed: string | null | undefined): string {
  const s = String(parsed ?? "").trim();
  return s || "OS";
}

function decToNum(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(String(v));
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve StockX slug + size + sell for one Galaxus STX line.
 * Slug from VariantMapping→KickDB urlKey, else styleId/supplierSku lookup.
 */
export async function resolveGalaxusStxBuyCandidate(input: {
  order: {
    id: string;
    galaxusOrderId: string;
    orderDate?: Date | null;
    deliveryType?: string | null;
  };
  line: {
    id: string;
    lineNumber?: number | null;
    gtin?: string | null;
    providerKey?: string | null;
    supplierPid?: string | null;
    supplierSku?: string | null;
    supplierVariantId?: string | null;
    productName?: string | null;
    description?: string | null;
    size?: string | null;
    quantity?: number | null;
    lineNetAmount?: unknown;
    priceLineAmount?: unknown;
    unitNetPrice?: unknown;
  };
  /** Explicit StockX urlKey for this line. Skips catalog slug lookup. */
  slug?: string | null;
  /** Collectible / no size chart. Forces OS and drops any KickDB size label. */
  oneSize?: boolean;
  /** Line-override from the user: buy even if the never-buy list blocks it. */
  forced?: boolean;
}): Promise<
  | { ok: true; candidate: GalaxusBuyCandidate }
  | { ok: false; reason: string }
> {
  const { order, line } = input;
  if (
    !input.forced &&
    isNeverBuyStockx(
      {
        title: line.productName,
        sku: line.supplierSku,
        gtin: line.gtin,
        supplierPid: line.supplierPid,
        providerKey: line.providerKey,
      },
      { directDelivery: order.deliveryType === "direct_delivery" }
    ).blocked
  ) {
    return { ok: false, reason: NEVER_BUY_STOCKX_REASON };
  }
  if (!isGalaxusStxSupplierLine(line)) {
    return { ok: false, reason: "not_stx_line" };
  }
  if (galaxusLineWarehouseStockHint(line)) {
    return { ok: false, reason: "warehouse_stock_hint" };
  }
  // Never buy on StockX what we already hold. The night buyer checked this before calling;
  // the batch-buy CLI did not (17 GTIN / 19 units were exposed on 2026-12-10). An explicit
  // forced slug or line-override is an operator decision and bypasses the check.
  if (!input.slug && !input.forced && line.gtin && ownedStockBlocks(await loadOwnedStockIndex(), { gtin: line.gtin })) {
    return { ok: false, reason: LOCAL_STOCK_REASON };
  }

  // One StockX purchase = one piece: compare it with what Galaxus pays for ONE piece, never the line total
  // (order 219185421: 12 pieces at 192.43 were checked against 2309.16, so any price passed).
  const sellChf = galaxusUnitNetRevenueChf(line);
  if (sellChf == null || sellChf <= 0) {
    return { ok: false, reason: "no_sell_chf" };
  }

  const gtin = String(line.gtin ?? "").trim() || null;
  /** The EU size Galaxus itself wrote (line or title), before any StockX row is read. */
  const soldEu = sizeEuFromGalaxusLine({ size: line.size, productName: line.productName, description: line.description });
  let sv: {
    supplierVariantId: string;
    gtin: string | null;
    providerKey: string | null;
    supplierSku: string | null;
    sizeRaw: string | null;
    expressBuyPrice: unknown;
    standardBuyPrice: unknown;
    price: unknown;
    deliveryType: string | null;
  } | null = null;

  if (gtin) {
    const rows = await prisma.supplierVariant.findMany({
      where: { gtin: { in: gtinLookupVariants(gtin) }, supplierVariantId: { startsWith: STX_PREFIX } },
      orderBy: [{ lastSyncAt: "desc" }, { updatedAt: "desc" }],
      take: 10,
      select: {
        supplierVariantId: true,
        gtin: true,
        providerKey: true,
        supplierSku: true,
        sizeRaw: true,
        expressBuyPrice: true,
        standardBuyPrice: true,
        price: true,
        deliveryType: true,
      },
    });
    // The EU size comes from the StockX chart row: sizeRaw is the US size on many of our rows ("9W").
    const euById = new Map<string, string | null>();
    if (rows.length > 1) {
      const chart = await prisma.kickDBVariant.findMany({
        where: { kickdbVariantId: { in: rows.map((r) => r.supplierVariantId.slice(STX_PREFIX.length)) } },
        select: { kickdbVariantId: true, sizeEu: true },
      });
      for (const c of chart) euById.set(c.kickdbVariantId, c.sizeEu);
    }
    sv = pickRowForSoldSize(
      rows.map((r) => ({ ...r, sizeEu: euById.get(r.supplierVariantId.slice(STX_PREFIX.length)) ?? r.sizeRaw })),
      { gtin, sizeEu: soldEu }
    );
    // The buyer pays StockX: a size we list at a GOAT price keeps StockX's own price here.
    if (sv) sv = await stockxRowAlone(sv);
  }

  let slug: string | null = null;
  let styleId: string | null = null;
  let sizeUsLabel: string | null = null;
  /** EU size on the same KickDB row as the label: what StockX says this barcode is. */
  let codeEu: string | null = null;
  if (gtin) {
    const kvRows = await prisma.kickDBVariant
      .findMany({
        where: { gtin: { in: gtinLookupVariants(gtin) }, sizeUs: { not: null } },
        select: { gtin: true, sizeUs: true, sizeEu: true },
        take: 10,
      })
      .catch(() => []);
    const kv = pickRowForSoldSize(kvRows, { gtin, sizeEu: soldEu });
    sizeUsLabel = kv?.sizeUs?.trim() || null;
    if (sizeUsLabel) codeEu = kv?.sizeEu?.trim() || null;
  }
  if (sv?.supplierVariantId) {
    const mapped = await prisma.variantMapping.findFirst({
      where: { supplierVariantId: sv.supplierVariantId },
      select: {
        kickdbVariant: {
          select: {
            sizeUs: true,
            sizeEu: true,
            product: { select: { urlKey: true, styleId: true } },
          },
        },
      },
    });
    if (!sizeUsLabel) {
      sizeUsLabel = mapped?.kickdbVariant?.sizeUs?.trim() || null;
      if (sizeUsLabel) codeEu = mapped?.kickdbVariant?.sizeEu?.trim() || null;
    }
    slug = mapped?.kickdbVariant?.product?.urlKey?.trim() || null;
    styleId = mapped?.kickdbVariant?.product?.styleId?.trim() || null;
  }

  if (!slug && (sv?.supplierSku || styleId)) {
    const sid = String(styleId || sv?.supplierSku || "").trim();
    if (sid) {
      const product = await prisma.kickDBProduct.findFirst({
        where: {
          styleId: { equals: sid, mode: "insensitive" },
          urlKey: { not: null },
        },
        select: { urlKey: true, styleId: true },
        orderBy: { updatedAt: "desc" },
      });
      slug = product?.urlKey?.trim() || null;
      styleId = product?.styleId?.trim() || styleId;
    }
  }

  // GTIN gone from catalog (old STX offer): exact normalized title match, unique only.
  if (!slug) {
    const byTitle = await resolveSlugByTitle(String(line.productName || ""));
    if (byTitle) {
      slug = byTitle.urlKey;
      styleId = byTitle.styleId ?? styleId;
    }
  }

  const forcedSlug = String(input.slug ?? "").trim();
  if (forcedSlug) slug = forcedSlug;

  if (!slug) {
    return { ok: false, reason: "slug_unresolved" };
  }

  // Slug known → never size_unresolved. Empty / missing size = OS class
  // (LEGO, plush, collectibles, Arc'teryx One size, skate decks).
  const sizeEU = input.oneSize
    ? "OS"
    : galaxusBuySizeEuOrOs(
        sizeEuFromGalaxusLine({
          // The name carries the EU size Galaxus sold; sizeRaw is the StockX size ("9" = US W 9 on
          // NB 990v5 W, EU 40.5). sizeRaw only when neither the line nor the name has a size.
          size:
            line.size ??
            (soldEu ? null : sv?.sizeRaw) ??
            null,
          productName: line.productName,
          description: line.description,
        })
      );

  // The label belongs to the barcode, the EU size to what the customer bought. When they disagree
  // the barcode is mis-sized at StockX: read the sold EU size on the product's own chart instead.
  // Only a size Galaxus itself wrote (line or title) is the sold size; the StockX sizeRaw fallback
  // is the same mis-sized source as the label, so a disagreement there cannot be settled.
  if (!input.oneSize && sizeUsLabel && codeSizeDisagrees(codeEu, sizeEU)) {
    const verdict = soldEu ? await kickdbSizeVerdict(slug, sizeEU).catch(() => null) : null;
    console.warn(
      `[STOCKX-AUTO] galaxus size conflict ${order.galaxusOrderId} gtin=${gtin} code=EU ${codeEu} (${sizeUsLabel}) sold=EU ${sizeEU} from=${soldEu ? "galaxus" : "stockx"} chart=${verdict?.kind ?? "-"}`
    );
    if (verdict?.kind === "exact") sizeUsLabel = labelFromChartToken(verdict.us);
    else if (verdict?.kind === "eu_only") sizeUsLabel = null;
    else return { ok: false, reason: SIZE_CONFLICT_REASON };
  }

  // expressBuyPrice is the web shop's lane (expedited); a Galaxus row may be express on the shipped lane only.
  const expressBuyChf =
    decToNum(sv?.expressBuyPrice) ??
    (String(sv?.deliveryType ?? "").startsWith("express") ? decToNum(sv?.price) : null);
  const standardBuyChf = decToNum(sv?.standardBuyPrice) ?? decToNum(sv?.price);
  let desiredLaneHint = chooseGalaxusDesiredLane(expressBuyChf, standardBuyChf) ?? "EXPRESS";
  if (findExpressShelfLock({ gtin, providerKey: line.providerKey ?? sv?.providerKey })) {
    const orderRow = await prisma.galaxusOrder.findUnique({
      where: { id: order.id },
      select: { deliveryType: true },
    });
    const forced = desiredLaneForExpressShelfOrder(orderRow?.deliveryType);
    if (forced) desiredLaneHint = forced;
  }

  return {
    ok: true,
    candidate: {
      galaxusOrderId: order.galaxusOrderId,
      galaxusOrderDbId: order.id,
      orderDate: order.orderDate ?? null,
      lineId: line.id,
      lineNumber: line.lineNumber ?? null,
      gtin,
      providerKey: String(line.providerKey ?? sv?.providerKey ?? "").trim() || null,
      productName: String(line.productName || line.description || "").trim() || slug,
      sizeEU,
      sellChf,
      slug,
      styleId,
      expressBuyChf,
      standardBuyChf,
      desiredLaneHint,
      supplierVariantId: sv?.supplierVariantId ?? null,
      sizeUsLabel: input.oneSize ? null : sizeUsLabel,
    },
  };
}

/** Unbought STX lines oldest-first (no LIVE GalaxusStockxMatch with order #; cancelled / refunded ones do not count). */
export async function listUnboughtGalaxusStxCandidates(opts?: {
  limit?: number;
  galaxusOrderId?: string;
  /** Inclusive orderDate upper bound (default: none). */
  orderDateLte?: Date;
}): Promise<GalaxusBuyCandidate[]> {
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  /**
   * Pull unbought STX lines via SQL (not "first N orders") so Oct backlog is not
   * skipped when hundreds of older fully-linked orders exist.
   */
  const orderIdFilter = opts?.galaxusOrderId
    ? String(opts.galaxusOrderId).trim()
    : null;
  const dateLte = opts?.orderDateLte ?? null;
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      orderDbId: string;
      galaxusOrderId: string;
      orderDate: Date | null;
      lineId: string;
    }>
  >(
    `
    SELECT o.id as "orderDbId",
           o."galaxusOrderId" as "galaxusOrderId",
           o."orderDate" as "orderDate",
           l.id as "lineId"
    FROM "GalaxusOrder" o
    JOIN "GalaxusOrderLine" l ON l."orderId" = o.id
    WHERE o."archivedAt" IS NULL
      AND o."cancelledAt" IS NULL
      AND l."closedAt" IS NULL
      AND (
        l."providerKey" ILIKE 'STX_%'
        OR l."supplierPid" ILIKE 'STX_%'
        OR l."supplierSku" ILIKE 'STX_%'
      )
      AND COALESCE(l."providerKey",'') NOT ILIKE 'THE_%'
      AND COALESCE(l."providerKey",'') NOT ILIKE 'NER_%'
      AND COALESCE(l."providerKey",'') NOT ILIKE 'GLD_%'
      AND o."galaxusOrderId" NOT ILIKE 'GX-TEST%'
      AND o."galaxusOrderId" NOT ILIKE 'PO-GX-TEST%'
      AND NOT EXISTS (
        SELECT 1 FROM "GalaxusStockxMatch" m
        WHERE m."galaxusOrderLineId" = l.id
          AND COALESCE(m."stockxOrderNumber", '') <> ''
          AND COALESCE(m."stockxStatus", '') !~* '(cancel|refund)'
      )
      ${orderIdFilter ? `AND o."galaxusOrderId" = $1` : ""}
      ${dateLte ? `AND o."orderDate" <= ${orderIdFilter ? "$2" : "$1"}` : ""}
    ORDER BY o."orderDate" ASC NULLS LAST, l."lineNumber" ASC NULLS LAST
    LIMIT ${Math.max(limit * 8, 80)}
    `,
    ...(orderIdFilter && dateLte
      ? [orderIdFilter, dateLte]
      : orderIdFilter
        ? [orderIdFilter]
        : dateLte
          ? [dateLte]
          : [])
  );

  const out: GalaxusBuyCandidate[] = [];
  for (const row of rows) {
    const order = await prisma.galaxusOrder.findUnique({
      where: { id: row.orderDbId },
      include: { lines: { where: { id: row.lineId } } },
    });
    const line = order?.lines?.[0];
    if (!order || !line) continue;
    if (!isGalaxusStxSupplierLine(line)) continue;
    if (galaxusLineWarehouseStockHint(line)) continue;

    // A cancelled / refunded buy does not occupy the unit: the line is to buy again.
    const linked = await prisma.galaxusStockxMatch.count({
      where: {
        galaxusOrderLineId: line.id,
        stockxOrderNumber: { not: "" },
        AND: [stockxStatusNotTerminalWhere({ nullable: true })],
      },
    });
    // Quantity 0 = Galaxus took the line down to nothing: never buy it (null still means one pair).
    const qty = line.quantity == null ? 1 : Math.round(Number(line.quantity));
    if (!Number.isFinite(qty) || qty <= 0) continue;
    if (linked >= qty) continue;

    const resolved = await resolveGalaxusStxBuyCandidate({ order, line });
    if (!resolved.ok) continue;
    out.push(resolved.candidate);
    if (out.length >= limit) return out;
  }
  return out;
}
