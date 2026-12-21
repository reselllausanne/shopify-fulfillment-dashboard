/**
 * Warehouse items received with a US size only (« US 8 », « US 8W ») get the EU size KickDB gives for one of their
 * barcodes, when every KickDB row of those barcodes agrees on a single EU size. Nothing else changes (the label, the
 * pairs, the prices stay); items KickDB does not know, or knows with two different EU sizes, are listed and left alone.
 *
 *   npx tsx scripts/warehouse/backfill-size-eu.ts            # dry run: what would change
 *   npx tsx scripts/warehouse/backfill-size-eu.ts --apply    # write
 *
 * Run with DATABASE_URL set to the direct connection (port 5432), never the transaction pooler.
 */
import { prisma } from "@/app/lib/prisma";
import { kickdbSizeEuForGtins } from "@/lib/warehouse/items";

const APPLY = process.argv.includes("--apply");

async function main() {
  const items = await prisma.$queryRaw<{ id: string; name: string; sizeLabel: string | null; gtins: string[]; present: number }[]>`
    SELECT i."id", i."name", i."sizeLabel",
           coalesce(array_agg(DISTINCT a."value") FILTER (WHERE a."value" IS NOT NULL), '{}') AS "gtins",
           (SELECT count(*)::int FROM "WarehouseUnit" u WHERE u."itemId" = i."id" AND u."presence" = 'PRESENT') AS "present"
    FROM "WarehouseItem" i
    LEFT JOIN "WarehouseItemAlias" a ON a."itemId" = i."id" AND a."namespace" = 'GTIN'
    WHERE coalesce(i."sizeEu", '') = '' AND i."status" <> 'MERGED'
    GROUP BY i."id"`;
  let found = 0;
  let written = 0;
  const unknown: string[] = [];
  for (const it of items) {
    const eu = await kickdbSizeEuForGtins(prisma as never, it.gtins);
    if (!eu) {
      if (it.present > 0) unknown.push(`${it.name} · ${it.sizeLabel ?? "?"}`);
      continue;
    }
    found += 1;
    console.log(`${APPLY ? "écrit" : "à écrire"} : ${it.name} · ${it.sizeLabel ?? "?"} → EU ${eu}${it.present ? ` (${it.present} en rayon)` : ""}`);
    if (!APPLY) continue;
    written += await prisma.$executeRaw`
      UPDATE "WarehouseItem"
      SET "sizeEu" = ${eu}, "searchText" = trim(coalesce("searchText", '') || ' eu ' || ${eu}), "updatedAt" = now()
      WHERE "id" = ${it.id} AND coalesce("sizeEu", '') = ''`;
  }
  console.log(`\n${items.length} articles sans taille EU · ${found} résolus par code-barres · ${APPLY ? `${written} écrits` : "rien écrit (ajouter --apply)"}`);
  console.log(`${unknown.length} articles en rayon restent sans taille EU (code-barres inconnu de KickDB ou tailles en désaccord) :`);
  for (const u of unknown) console.log(`  ${u}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
