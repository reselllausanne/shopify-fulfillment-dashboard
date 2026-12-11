import { prisma } from "@/app/lib/prisma";

/** One of these written forms is a product barcode of our catalogue (indexed columns, exact values). */
export async function isKnownProductGtin(variants: string[]): Promise<boolean> {
  if (!variants.length) return false;
  const [sv, kv] = await Promise.all([
    prisma.supplierVariant.findFirst({ where: { gtin: { in: variants } }, select: { id: true } }),
    prisma.kickDBVariant.findFirst({ where: { OR: [{ gtin: { in: variants } }, { ean: { in: variants } }] }, select: { id: true } }),
  ]);
  return Boolean(sv || kv);
}
