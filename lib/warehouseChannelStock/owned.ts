import { isWarehouseGalaxusMirrorLive } from "./config";

/**
 * Barcodes (digits, no leading zeros) with a sellable pair on the warehouse shelves, for the automatic buyer's
 * "we own it" guard: a pair we hold is never bought again on StockX for an order. `onHand`, not `qty`: a pair held
 * back for an order is exactly the one that must not be bought elsewhere. Empty unless the switch is « live ».
 */
export async function loadWarehouseOwnedGtinKeys(): Promise<string[]> {
  if (!isWarehouseGalaxusMirrorLive()) return [];
  try {
    const { prisma } = await import("@/app/lib/prisma");
    const rows = await prisma.$queryRawUnsafe<{ gtinKey: string }[]>(`SELECT "gtinKey" FROM "WarehouseChannelStock" WHERE "onHand" > 0`);
    return rows.map((r) => String(r.gtinKey));
  } catch {
    return [];
  }
}
