/**
 * A4 landscape aisle sign (start of aisle), racks/levels read from the LOCAL live DB (no write).
 *   WAREHOUSE_TEST_DATABASE_URL=postgresql://...127.0.0.1.../warehouse_live?schema=public \
 *     npx tsx scripts/warehouse/render-aisle-sign.ts <sector> <rowNo> [outPdf] [siteCode=CH01]
 * Example: ... render-aisle-sign.ts A 1 ~/Desktop/panneau-rangee-A-01.pdf
 */
import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { renderAisleSignPdf } from "../../lib/warehouse/labels";

const url = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) throw new Error("WAREHOUSE_TEST_DATABASE_URL doit pointer sur une base locale.");
const sector = (process.argv[2] ?? "").toUpperCase();
const rowNo = Number(process.argv[3]);
if (!sector || !Number.isInteger(rowNo) || rowNo < 1) throw new Error("Usage: render-aisle-sign.ts <sector> <rowNo> [outPdf] [siteCode]");
const out = process.argv[4] ?? `/tmp/panneau-rangee-${sector}-${String(rowNo).padStart(2, "0")}.pdf`;
const siteCode = process.argv[5] ?? "CH01";
const db = new PrismaClient({ datasources: { db: { url } } });

async function main() {
  const locs = await db.$queryRaw<{ shortCode: string; kind: string; walkSequence: number }[]>`
    SELECT l."shortCode", l."kind", l."walkSequence" FROM "WarehouseLocation" l JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE s."code" = ${siteCode} AND l."sector" = ${sector} AND l."rowNo" = ${rowNo} AND l."kind" IN ('ROW','RACK','LEVEL') AND l."status" <> 'RETIRED'
    ORDER BY l."walkSequence", l."shortCode"`;
  const row = locs.find((l) => l.kind === "ROW");
  if (!row) throw new Error(`Rangée ${sector}-${rowNo} introuvable sur ${siteCode}`);
  const racks = locs
    .filter((l) => l.kind === "RACK")
    .sort((a, b) => a.shortCode.localeCompare(b.shortCode))
    .map((r) => ({
      shortCode: r.shortCode,
      levels: locs.filter((l) => l.kind === "LEVEL" && l.shortCode.startsWith(`${r.shortCode}-`)).map((l) => Number(l.shortCode.split("-").pop())).sort((a, b) => a - b),
    }));
  writeFileSync(out, renderAisleSignPdf({ sector, rowNo, rowShortCode: row.shortCode, racks }));
  console.log(out, row.shortCode, JSON.stringify(racks));
}
main().finally(() => db.$disconnect());
