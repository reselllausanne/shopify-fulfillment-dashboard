/**
 * Warehouse items without EU size get one: the EU size their label already states (« 40.5 », « 36 2/3 »), else the one
 * KickDB gives for one of their barcodes when every KickDB row agrees, else the brand chart for a US size (« US 8 »,
 * « US 8W », kids « US 3.5Y » / « US 7C »). Garment labels
 * stored as « US US M » become « M ». Nothing else changes (pairs, prices). Items left without EU size are listed.
 *
 *   npx tsx scripts/warehouse/backfill-size-eu.ts            # dry run: what would change
 *   npx tsx scripts/warehouse/backfill-size-eu.ts --apply    # write
 *
 * Run with DATABASE_URL set to the direct connection (port 5432), never the transaction pooler.
 */
import { prisma } from "@/app/lib/prisma";
import { kickdbSizeEuForGtins } from "@/lib/warehouse/items";
import { chartSizeEu, cleanSizeLabel, euFromLabel } from "@/lib/warehouse/sizeEu";
import "@/lib/warehouseSizeCharts";

const APPLY = process.argv.includes("--apply");

async function main() {
  const items = await prisma.$queryRaw<
    { id: string; name: string; brand: string | null; sizeLabel: string | null; sizeEu: string | null; gtins: string[]; present: number }[]
  >`
    SELECT i."id", i."name", i."brand", i."sizeLabel", i."sizeEu",
           coalesce(array_agg(DISTINCT a."value") FILTER (WHERE a."value" IS NOT NULL), '{}') AS "gtins",
           (SELECT count(*)::int FROM "WarehouseUnit" u WHERE u."itemId" = i."id" AND u."presence" = 'PRESENT') AS "present"
    FROM "WarehouseItem" i
    LEFT JOIN "WarehouseItemAlias" a ON a."itemId" = i."id" AND a."namespace" = 'GTIN'
    WHERE (coalesce(i."sizeEu", '') = '' OR i."sizeLabel" ~* '^us\\s+us') AND i."status" <> 'MERGED'
    GROUP BY i."id"`;
  let changed = 0;
  let written = 0;
  const left: string[] = [];
  const bySource = { fromLabel: 0, kickdb: 0, chart: 0, label: 0 };
  for (const it of items) {
    const label = cleanSizeLabel(it.sizeLabel);
    let eu = it.sizeEu?.trim() || null;
    let source = "";
    if (!eu) {
      eu = euFromLabel(label);
      if (eu) source = "étiquette";
    }
    if (!eu) {
      eu = await kickdbSizeEuForGtins(prisma as never, it.gtins);
      if (eu) source = "KickDB";
      else {
        eu = chartSizeEu({ brand: it.brand, name: it.name, sizeLabel: label });
        if (eu) source = "tableau de tailles";
      }
    }
    const labelChanged = (label ?? null) !== (it.sizeLabel ?? null);
    const euChanged = Boolean(eu) && !it.sizeEu?.trim();
    if (!labelChanged && !euChanged) {
      if (it.present > 0) left.push(`${it.name} · ${it.sizeLabel ?? "?"}`);
      continue;
    }
    changed += 1;
    if (euChanged) bySource[source === "KickDB" ? "kickdb" : source === "étiquette" ? "fromLabel" : "chart"] += 1;
    if (labelChanged) bySource.label += 1;
    const what = [euChanged ? `EU ${eu} (${source})` : "", labelChanged ? `étiquette « ${it.sizeLabel} » → « ${label ?? "—"} »` : ""].filter(Boolean).join(", ");
    console.log(`${APPLY ? "écrit" : "à écrire"} : ${it.name} · ${it.sizeLabel ?? "?"} → ${what}${it.present ? ` (${it.present} en rayon)` : ""}`);
    if (!APPLY) continue;
    const newEu = euChanged ? eu : it.sizeEu;
    written += await prisma.$executeRaw`
      UPDATE "WarehouseItem"
      SET "sizeEu" = ${newEu}, "sizeLabel" = ${label},
          "searchText" = trim(coalesce("searchText", '') || ${euChanged ? ` eu ${eu}` : ""}), "updatedAt" = now()
      WHERE "id" = ${it.id}`;
  }
  console.log(
    `\n${items.length} articles examinés · ${changed} à corriger (EU lue sur l'étiquette ${bySource.fromLabel}, par KickDB ${bySource.kickdb}, par tableau ${bySource.chart}, étiquettes « US US » ${bySource.label}) · ${APPLY ? `${written} écrits` : "rien écrit (ajouter --apply)"}`
  );
  console.log(`${left.length} articles en rayon restent sans taille EU (vêtements, objets, marque sans tableau) :`);
  for (const u of left) console.log(`  ${u}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
