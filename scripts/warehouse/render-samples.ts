/**
 * Sample labels from the LOCAL live DB (no write): a pair + level A-01-01-1 -> PDF at exact 50 x 30 mm.
 *   WAREHOUSE_TEST_DATABASE_URL=postgresql://...127.0.0.1.../warehouse_live?schema=public npx tsx scripts/warehouse/render-samples.ts [outDir]
 */
import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import * as printing from "../../lib/warehouse/printing";
import { LABEL_PROFILES, renderLabelsPdf } from "../../lib/warehouse/labels";

const url = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) throw new Error("WAREHOUSE_TEST_DATABASE_URL doit pointer sur une base locale.");
const db = new PrismaClient({ datasources: { db: { url } } });
const out = process.argv[2] ?? "/tmp";

async function main() {
  const unit = (await db.$queryRaw<{ id: string }[]>`
    SELECT u."id" FROM "WarehouseUnit" u JOIN "WarehouseItem" i ON i."id" = u."itemId"
    WHERE i."name" ILIKE '%Stealth%' AND i."sizeLabel" ILIKE '%36%' ORDER BY u."createdAt" DESC LIMIT 1`)[0];
  const level = (await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WarehouseLocation" WHERE "kind" = 'LEVEL' AND "shortCode" = 'A-01-01-1' LIMIT 1`)[0];
  if (!unit || !level) throw new Error(`Introuvable: unit=${unit?.id} level=${level?.id}`);
  const pair = await printing.buildPairLabelPayload(db as never, unit.id);
  const loc = await printing.buildLocationLabelPayload(db as never, level.id);
  const { siteId: _s, ...locPayload } = loc;
  writeFileSync(`${out}/etiquette-paire.pdf`, renderLabelsPdf([{ payload: pair, ...LABEL_PROFILES.PAIR }]));
  writeFileSync(`${out}/etiquette-niveau.pdf`, renderLabelsPdf([{ payload: locPayload, ...LABEL_PROFILES.LOCATION }]));
  console.log(pair.code, locPayload.code);
}
main().finally(() => db.$disconnect());
