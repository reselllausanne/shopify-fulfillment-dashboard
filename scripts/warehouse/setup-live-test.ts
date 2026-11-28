/**
 * Empty site for a physical test with real pairs — LOCAL TEST DATABASE ONLY.
 *
 *   WAREHOUSE_TEST_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live?schema=public \
 *     npx tsx scripts/warehouse/setup-live-test.ts [--bare] [--cups-queue Inateck_PR40 | --qz "Inateck PR40"] [--labels-out ~/Downloads/niveaux-CH01.pdf]
 *
 * Unlike seed-demo.ts it creates NO pair, NO catalogue entry and no demo partner price: only the
 * structure a real test needs — site CH01 (Etoy), one small rack in each of sectors A, B and C,
 * the receiving / cart / quarantine places, one operator, one station and the label printer.
 * Refuses anything that is not 127.0.0.1 / localhost. Safe to run twice (does nothing if CH01 exists).
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import * as locations from "../../lib/warehouse/locations";
import * as operators from "../../lib/warehouse/operators";
import * as printing from "../../lib/warehouse/printing";
import { renderLabelsPdf } from "../../lib/warehouse/labels";

const url = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error("Refus : WAREHOUSE_TEST_DATABASE_URL doit pointer sur une base locale (127.0.0.1).");
  process.exit(1);
}
process.env.WAREHOUSE_MODULE_ENABLED = "true";
process.env.WAREHOUSE_WRITES_ENABLED = "true";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
// Default: the server prints straight into the CUPS queue of this Mac (no QZ Tray). `--qz <name>` = QZ Tray instead.
const qzName = arg("--qz");
const printerSystemName = qzName ?? arg("--cups-queue") ?? "Inateck_PR40";
const labelsOut = arg("--labels-out");
// --bare: no sector, rack, level or zone at all; they are created by hand from the Emplacements screen.
const bare = process.argv.includes("--bare");

const db = new PrismaClient({ datasources: { db: { url } } });

async function main() {
  const have = await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WarehouseSite" WHERE "code" = 'CH01'`;
  if (have[0]) {
    console.log("CH01 existe déjà : rien à créer.");
  } else {
    const site = await locations.createSite(db, { code: "CH01", name: "Etoy", countryCode: "CH" });
    if (!bare) {
      for (const sector of ["A", "B", "C"]) {
        await locations.generateRacks(db, { siteId: site.id, sector, rowFrom: 1, rowTo: 1, racksPerRow: 1, levelsPerRack: 2, capacityPerLevel: 12 });
      }
      await locations.createSpecialLocation(db, { siteId: site.id, kind: "RECEIVING" });
      await locations.createSpecialLocation(db, { siteId: site.id, kind: "CART" });
      await locations.createSpecialLocation(db, { siteId: site.id, kind: "QUARANTINE" });
    }

    // The owner choices of the test: Resell Lausanne itself, or the pilot partner (a test row, no agreement, no price).
    await db.$executeRaw`
      INSERT INTO "Partner" ("id", "key", "name", "active", "updatedAt") VALUES (${randomUUID()}, 'TONY', 'Tony', true, now())
      ON CONFLICT ("key") DO NOTHING`;

    await operators.createOperator(db, { name: "Test entrepôt", code: "TEST01" });
    const station = await printing.createStation(db, { siteId: site.id, name: "Poste Mac" });
    // QZ settings proven on this printer by QZ Tray's own log: explicit 50 x 30 size, 203 dpi, no margin.
    // (The CUPS queue Inateck_PR40 already has PageSize=Custom.50x30mm; the server sends that size too.)
    const printer = await printing.createPrinter(db, {
      siteId: site.id,
      name: "Inateck PR40",
      adapter: qzName ? "QZ_TRAY" : "CUPS_LOCAL",
      systemName: printerSystemName,
      mediaWidthMm: 50,
      mediaHeightMm: 30,
      dpi: 203,
      orientation: "portrait",
      marginMm: 0,
      useDriverPaperSize: false,
      supportedKinds: ["PAIR", "LOCATION"],
    });
    await printing.setStationRoute(db, { stationId: station.id, labelKind: "PAIR", printerId: printer.id });
    await printing.setStationRoute(db, { stationId: station.id, labelKind: "LOCATION", printerId: printer.id });
    console.log(`Créé : site CH01 (Etoy), ${bare ? "aucun emplacement" : "niveaux A/B/C"}, poste « ${station.name} », imprimante « ${printer.name} » (50 × 30).`);
  }

  if (labelsOut) {
    const levels = await locations.listLocations(db, { kinds: ["LEVEL"], siteId: (await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WarehouseSite" WHERE "code" = 'CH01'`)[0].id, limit: 50 });
    const pdf = renderLabelsPdf(
      levels.items.map((l) => ({ payload: { kind: "LOCATION" as const, code: l.code, shortCode: l.shortCode, locationKind: l.kind }, widthMm: 50, heightMm: 30 }))
    );
    writeFileSync(labelsOut, pdf);
    console.log(`Étiquettes de niveau 50 × 30 (${levels.items.length}) : ${labelsOut}`);
    for (const l of levels.items) console.log(`  ${l.code}  (court : ${l.shortCode})`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
