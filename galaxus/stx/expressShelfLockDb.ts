import { prisma } from "@/app/lib/prisma";
import { extractVariantGtin } from "@/galaxus/kickdb/client";
import { selectStxStandardOffer } from "@/galaxus/stx/offerSelection";
import { validateGtin } from "@/app/lib/normalize";
import {
  expressShelfProviderKeys,
  findExpressShelfLock,
  mergeExpressShelfNote,
  nextExpressShelfQty,
} from "@/galaxus/stx/expressShelfLock";

/** Keep StockX standard ask depth on the note so the post-sell fallback qty is real. */
export async function rememberExpressShelfStandardAsksFromPayload(payload: unknown): Promise<void> {
  const variants = Array.isArray((payload as { variants?: unknown })?.variants)
    ? ((payload as { variants: unknown[] }).variants)
    : [];
  if (variants.length === 0) return;

  for (const variant of variants) {
    const gtinRaw = extractVariantGtin(variant as Parameters<typeof extractVariantGtin>[0]);
    const gtin = gtinRaw && validateGtin(gtinRaw) ? gtinRaw : null;
    const sku = findExpressShelfLock({ gtin });
    if (!sku) continue;
    const offer = selectStxStandardOffer((variant as { prices?: unknown }).prices);
    const asks = offer && offer.asks > 0 ? Math.floor(offer.asks) : 0;
    const row = await prisma.supplierVariant.findFirst({
      where: {
        OR: [
          { providerKey: { in: expressShelfProviderKeys(sku) } },
          { gtin: { in: sku.gtins } },
        ],
      },
      select: { supplierVariantId: true, manualNote: true },
    });
    if (!row) continue;
    const next = mergeExpressShelfNote(row.manualNote, asks);
    if (next === row.manualNote) continue;
    await prisma.supplierVariant.update({
      where: { supplierVariantId: row.supplierVariantId },
      data: { manualNote: next },
    });
  }
}

/** Galaxus sale/return moves the express allocation. Other channels do not. */
export async function applyExpressShelfLockQtyDelta(
  tx: {
    supplierVariant: {
      findUnique: (args: unknown) => Promise<{ manualStock: number | null } | null>;
      update: (args: unknown) => Promise<unknown>;
    };
  },
  input: {
    supplierVariantId: string;
    gtin?: string | null;
    providerKey?: string | null;
    quantityDelta: number;
  }
): Promise<void> {
  const sku = findExpressShelfLock(input);
  if (!sku) return;
  const row = await tx.supplierVariant.findUnique({
    where: { supplierVariantId: input.supplierVariantId },
    select: { manualStock: true },
  });
  if (!row || row.manualStock == null) return;
  const current = Math.max(0, Math.floor(Number(row.manualStock)));
  const next = nextExpressShelfQty(current, input.quantityDelta, sku.qty);
  if (next === current) return;
  await tx.supplierVariant.update({
    where: { supplierVariantId: input.supplierVariantId },
    data: { manualStock: next, manualUpdatedAt: new Date() },
  });
}
