/**
 * Pairs that left without the warehouse knowing (shipped before the shelves were tracked): out of the stock as
 * sold, through the same service as every gesture. Dry run unless --apply. Owner decision required per run.
 *
 *   DIRECT_URL=… npx tsx scripts/warehouse/mark-shipped-out.ts "<reason>" <gtin> [<gtin>…] [--count=N] [--apply]
 *   --count=N  only the N oldest pairs (by reception), else every present pair of the codes
 */
import { PrismaClient } from "@prisma/client";
import * as units from "../../lib/warehouse/units";

process.env.WAREHOUSE_MODULE_ENABLED = "true";
process.env.WAREHOUSE_WRITES_ENABLED = "true";

const apply = process.argv.includes("--apply");
const countArg = process.argv.find((a) => a.startsWith("--count="));
const count = countArg ? Number(countArg.slice(8)) : null;
const [reason, ...gtins] = process.argv.slice(2).filter((a) => a !== "--apply" && !a.startsWith("--count="));
if (count !== null && !(Number.isInteger(count) && count > 0)) {
  console.error("--count doit être un entier positif");
  process.exit(1);
}
if (!reason || !gtins.length || gtins.some((g) => !/^\d{8,14}$/.test(g))) {
  console.error('usage: mark-shipped-out.ts "<reason>" <gtin> [<gtin>…] [--apply]');
  process.exit(1);
}

(async () => {
  const db = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL } } });
  try {
    const found = await db.$queryRaw<{ id: string; name: string; gtin: string; owner: string }[]>`
      SELECT u."id", i."name", i."gtin", u."ownerKind"::text AS "owner" FROM "WarehouseUnit" u
      JOIN "WarehouseItem" i ON i."id" = u."itemId"
      WHERE i."gtin" = ANY(${gtins}) AND u."presence" = 'PRESENT'
      ORDER BY u."receivedAt" ASC NULLS LAST, u."createdAt" ASC`;
    if (count !== null) found.splice(count);
    for (const u of found) console.log(`${u.id.slice(0, 8)} ${u.gtin} ${u.owner} ${u.name}`);
    if (found.some((u) => u.owner !== "OWN")) throw new Error("Une paire de déposant est dans la liste : arrêt.");
    console.log(`${found.length} paire(s) → sortie (vendue).`);
    if (!apply) return console.log("Essai à blanc : relancer avec --apply.");
    for (const u of found) {
      await units.markUnitOut(db as never, { opKey: `shipped-out:${u.id}`, unitId: u.id, outReason: "SOLD", reason, note: "Sortie par script mark-shipped-out" }, { role: "system", operatorId: null, stationId: null });
    }
    console.log("Enregistré.");
  } finally {
    await db.$disconnect();
  }
})().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
