/**
 * "Too good to be true" guard. A StockX all-in price far below what retail suppliers ask for the
 * same GTIN is a wrong product, a wrong size grid or a bad listing, not a deal.
 * Ratio 0.35: on 115 Galaxus buys with a retail reference (2026-11-20 → 12-11) nothing legit went
 * under 37% (Ugg Classic Mini II at 104 vs 286). Saucony Omni 9 Black Silver Grey sat at 53%,
 * inside the legit Ugg band, so it is blocked by NEVER_BUY_STOCKX, not by this ratio.
 * The pair is parked for review (needs_review, reason suspect_cheap). The run goes on.
 */
import { prisma } from "@/app/lib/prisma";

export const SUSPECT_CHEAP_REASON = "suspect_cheap";
/** StockX all-in below this share of the cheapest retail supplier = suspect. */
export const SUSPECT_CHEAP_RATIO = Number(process.env.STOCKX_BUYER_SUSPECT_CHEAP_RATIO || 0.35);

/** Pure, tested. */
export function suspectCheapVerdict(input: {
  stockxChf: number | null | undefined;
  retailChf: number | null | undefined;
  ratio?: number;
}): { suspect: boolean; detail: string } {
  const ratio = input.ratio ?? SUSPECT_CHEAP_RATIO;
  const s = Number(input.stockxChf);
  const r = Number(input.retailChf);
  if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(r) || r <= 0) return { suspect: false, detail: "" };
  const share = s / r;
  if (share >= ratio) return { suspect: false, detail: "" };
  return {
    suspect: true,
    detail: `stockx ${s.toFixed(2)} = ${Math.round(share * 100)}% of retail ${r.toFixed(2)} (< ${Math.round(ratio * 100)}%): wrong product? verify before buying`,
  };
}

/** Cheapest non-StockX supplier price for the same GTIN as this StockX supplier variant. */
export async function retailReferenceChf(supplierVariantId: string | null | undefined): Promise<number | null> {
  if (!supplierVariantId) return null;
  const sv = await prisma.supplierVariant.findUnique({ where: { supplierVariantId }, select: { gtin: true } });
  const gtin = String(sv?.gtin ?? "").trim();
  if (!gtin) return null;
  const rows = await prisma.supplierVariant.findMany({
    // Our warehouse rows (whs:) carry our own Galaxus price, not a retail reference.
    where: { gtin, NOT: [{ supplierVariantId: { startsWith: "stx_" } }, { providerKey: { startsWith: "STX_" } }, { supplierVariantId: { startsWith: "whs:" } }] },
    select: { price: true },
  });
  const prices = rows.map((r) => Number(r.price)).filter((p) => Number.isFinite(p) && p > 0);
  return prices.length ? Math.min(...prices) : null;
}
