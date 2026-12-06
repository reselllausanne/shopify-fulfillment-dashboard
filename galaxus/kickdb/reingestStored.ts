/**
 * Re-apply the StockX payload we already hold for a product (`KickDBProduct.rawJson`, lanes
 * merged at every pckt price tick) through the normal ingest, without any pckt call.
 *
 * Why: the STX bulk sync skips `manualLock` rows (physical liquidation locks). When such a
 * lock is released the row keeps the stock/price frozen at lock time, usually 0, until the
 * next wave happens to touch the product (hours). Re-ingesting the stored payload restores
 * live values for every unlocked size at once.
 */
import { prisma } from "@/app/lib/prisma";
import { upsertKickdbProductPayload } from "@/galaxus/kickdb/upsertProduct";

export type ReingestStoredResult =
  | { ok: true; kickdbProductId: string; touched: number; stockZeroed: number }
  | { ok: false; error: string };

export async function reingestStoredStxProduct(kickdbProductId: string): Promise<ReingestStoredResult> {
  const row = await prisma.kickDBProduct.findUnique({
    where: { kickdbProductId },
    select: { rawJson: true, notFound: true },
  });
  if (!row) return { ok: false, error: `no KickDBProduct ${kickdbProductId}` };
  if (row.notFound) return { ok: false, error: `product ${kickdbProductId} flagged notFound (delisted)` };
  const payload = row.rawJson;
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { variants?: unknown }).variants)) {
    return { ok: false, error: `stored payload of ${kickdbProductId} has no variants` };
  }
  const res = await upsertKickdbProductPayload({ data: payload as Record<string, unknown>, priceOnly: true, skipShopifyPriceSync: true });
  if (!res.ok) return { ok: false, error: res.error };
  const sync = "supplierVariantSync" in res ? res.supplierVariantSync : null;
  return {
    ok: true,
    kickdbProductId,
    touched: sync ? sync.created + sync.updated : 0,
    stockZeroed: sync ? sync.stockZeroed : 0,
  };
}

/** `stx_<variantId>` → its product → re-ingest. Never throws. */
export async function reingestStoredStxProductForSupplierVariant(
  supplierVariantId: string
): Promise<ReingestStoredResult> {
  try {
    const variantId = supplierVariantId.replace(/^stx_/, "");
    if (!variantId || variantId === supplierVariantId) return { ok: false, error: `not an STX supplier variant: ${supplierVariantId}` };
    const v = await prisma.kickDBVariant.findUnique({
      where: { kickdbVariantId: variantId },
      select: { product: { select: { kickdbProductId: true } } },
    });
    if (!v?.product?.kickdbProductId) return { ok: false, error: `no KickDB product for ${supplierVariantId}` };
    return await reingestStoredStxProduct(v.product.kickdbProductId);
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e).slice(0, 200) };
  }
}
