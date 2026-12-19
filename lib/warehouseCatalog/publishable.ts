import { prisma } from "@/app/lib/prisma";

/**
 * The warehouse ProviderKeys (WHS_) Galaxus already received in a product file (WarehouseGalaxusStatus.productSentAt):
 * the stock and price files may speak of them. A key not in the set is left out of their election, so the barcode
 * keeps whatever other offer it had and Galaxus never gets a quantity for a product it does not know.
 *
 * An unreadable table (migration not applied yet) gives an empty set: no WHS_ row goes out, nothing else changes.
 */
export async function loadPublishableWarehouseKeys(): Promise<Set<string>> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ whsKey: string }[]>(
      `SELECT "whsKey" FROM "WarehouseGalaxusStatus" WHERE "whsKey" IS NOT NULL AND "productSentAt" IS NOT NULL`
    );
    return new Set(rows.map((r) => String(r.whsKey)));
  } catch (err: any) {
    console.warn("[warehouse-catalog] publishable keys unreadable, no WHS_ row in stock/price files", err?.message ?? err);
    return new Set();
  }
}
