/**
 * Records by hand the sale of one pair (lot 1 has no channel link) — LOCAL DATABASE ONLY.
 * Exit with outReason SOLD through the same service as every other gesture. Dry run unless --apply.
 *
 *   WAREHOUSE_TEST_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live?schema=public \
 *     npx tsx scripts/warehouse/record-manual-sale.ts <unitId|8-char ref> <Shopify|Galaxus|Decathlon|Magasin> <dd.mm.yyyy> <order> [--apply]
 */
import { PrismaClient } from "@prisma/client";
import * as units from "../../lib/warehouse/units";

const url = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error("Refus : WAREHOUSE_TEST_DATABASE_URL doit pointer sur une base locale (127.0.0.1).");
  process.exit(1);
}
process.env.WAREHOUSE_MODULE_ENABLED = "true";
process.env.WAREHOUSE_WRITES_ENABLED = "true";

const apply = process.argv.includes("--apply");
const [ref, channel, date, order] = process.argv.slice(2).filter((a) => a !== "--apply");
if (!/^[0-9a-f-]{8,36}$/.test(ref ?? "") || !/^(Shopify|Galaxus|Decathlon|Magasin)$/.test(channel ?? "") || !/^\d{2}\.\d{2}\.\d{4}$/.test(date ?? "") || !order) {
  console.error("usage: record-manual-sale.ts <unitId|ref> <Shopify|Galaxus|Decathlon|Magasin> <dd.mm.yyyy> <order> [--apply]");
  process.exit(1);
}

(async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    const found = await db.$queryRaw<{ id: string; presence: string; name: string; owner: string | null }[]>`
      SELECT u."id", u."presence", i."name", p."name" AS "owner" FROM "WarehouseUnit" u
      JOIN "WarehouseItem" i ON i."id" = u."itemId" LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
      WHERE u."id" LIKE ${`${ref}%`}`;
    if (found.length !== 1) throw new Error(`${found.length} paire(s) pour ${ref}`);
    const unit = found[0];
    console.log(`${unit.name} · ${unit.owner ?? "stock propre"} · ${unit.presence} → vendue (${channel} ${date}, commande ${order})`);
    if (unit.presence !== "PRESENT") throw new Error("La paire n'est pas présente : rien à enregistrer.");
    if (!apply) return console.log("Essai à blanc : relancer avec --apply.");
    await units.markUnitOut(
      db,
      { opKey: `manual-sale:${unit.id}`, unitId: unit.id, outReason: "SOLD", reason: `Vente ${channel} du ${date}`, note: `Commande ${order}, saisie manuelle` },
      { role: "system", operatorId: null, stationId: null }
    );
    console.log("Enregistré.");
  } finally {
    await db.$disconnect();
  }
})().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
