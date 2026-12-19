import { Prisma } from "@prisma/client";
import type { WarehouseConn, WarehouseTx } from "./db";
import { BOXES_FAMILY, resolveProductFamily, type FamilyFacts, type ProductFamily } from "./productFamily";

/** Families that have their own rack on the site (a blocked or full level still counts: nothing overflows). */
export async function dedicatedFamilies(conn: WarehouseConn, siteId: string): Promise<Set<string>> {
  const rows = await conn.$queryRaw<{ f: string }[]>(Prisma.sql`
    SELECT DISTINCT "productFamily" AS "f" FROM "WarehouseLocation"
    WHERE "siteId" = ${siteId} AND "kind" = 'LEVEL' AND "status" <> 'RETIRED'`);
  return new Set(rows.map((r) => r.f));
}

/** The family whose levels take this item here. Without a dedicated rack on the site, it goes with the general stock. */
export function effectiveFamily(facts: FamilyFacts, dedicated: Set<string>): ProductFamily {
  const family = resolveProductFamily(facts);
  return dedicated.has(family) ? family : "SHOES";
}

export async function itemFamilyOnSite(conn: WarehouseConn, siteId: string, itemId: string): Promise<ProductFamily> {
  const rows = await conn.$queryRaw<FamilyFacts[]>(Prisma.sql`
    SELECT "productFamily" AS "override", "brand", "name", "sizeLabel", "sizeEu" FROM "WarehouseItem" WHERE "id" = ${itemId}`);
  return effectiveFamily(rows[0] ?? {}, await dedicatedFamilies(conn, siteId));
}

/** After a rack or item type change: places reserved on a level of the wrong family go back to the queue. */
export async function releaseWrongFamilyReservationsTx(tx: WarehouseTx, siteId: string): Promise<number> {
  const dedicated = await dedicatedFamilies(tx, siteId);
  const rows = await tx.$queryRaw<(FamilyFacts & { taskId: string; locationId: string; levelFamily: string; asBox: boolean })[]>(Prisma.sql`
    SELECT t."id" AS "taskId", l."id" AS "locationId", l."productFamily" AS "levelFamily",
           i."productFamily" AS "override", i."brand", i."name", i."sizeLabel", i."sizeEu",
           EXISTS (SELECT 1 FROM "WarehouseCase" c WHERE c."id" = u."caseId" AND c."status" = 'ACTIVE' AND c."locationId" = u."currentLocationId") AS "asBox"
    FROM "WarehousePutawayTask" t
    JOIN "WarehouseUnit" u ON u."id" = t."unitId"
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    JOIN "WarehouseLocation" l ON l."id" = t."proposedLocationId"
    WHERE t."siteId" = ${siteId} AND t."status" = 'RESERVED' AND l."kind" = 'LEVEL'
    ORDER BY t."id" FOR UPDATE OF t`);
  // A box is put away as one, on a boxes level; a pair never goes on one.
  const wrong = rows.filter((r) => (r.asBox ? BOXES_FAMILY : effectiveFamily(r, dedicated)) !== r.levelFamily);
  for (const r of wrong) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehousePutawayTask" SET "status" = 'PENDING', "proposedLocationId" = NULL, "reservedAt" = NULL,
        "reservationExpiresAt" = NULL, "holdReason" = 'FAMILY_CHANGED', "updatedAt" = now() WHERE "id" = ${r.taskId}`);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "reservedCount" = GREATEST("reservedCount" - 1, 0), "updatedAt" = now() WHERE "id" = ${r.locationId}`);
  }
  return wrong.length;
}
