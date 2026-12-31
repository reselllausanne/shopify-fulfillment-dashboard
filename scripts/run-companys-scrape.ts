/**
 * Daily read of the Companys shop.
 *
 *   npx tsx scripts/run-companys-scrape.ts               read everything, check it, keep it in .data/companys
 *   npx tsx scripts/run-companys-scrape.ts --write       … and update prices and stock in the catalogue tables
 *   npx tsx scripts/run-companys-scrape.ts --from-file   no reading: use the last complete read again
 *   npx tsx scripts/run-companys-scrape.ts --max=200     short try, never written
 *
 * Exit code 0 = complete, 2 = the read failed its checks, 1 = crash. 1 and 2 ring the phone when run with --write.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import {
  companysDataDir,
  companysHealth,
  lastCompleteCompanysRead,
  readCompanysCatalog,
  saveCompanysRead,
  type CompanysRead,
} from "@/app/lib/companysCatalog";
import { COMPANYS_SUPPLIER_KEY, selectCompanysOffers } from "@/app/lib/companysOffers";
import { storeScrapedOffers, type SqlRunner } from "@/app/lib/scrapedShop";
import { prismaDirect } from "@/app/lib/prisma";
import { notifyNtfy } from "@/lib/notify/ntfy";

const has = (flag: string) => process.argv.includes(flag);
const maxArg = process.argv.find((a) => a.startsWith("--max="));
const maxProducts = maxArg ? Math.max(1, Number(maxArg.split("=")[1]) || 1) : undefined;
const write = has("--write") && !maxProducts;
/** A kept read older than this no longer says what the shop has. */
const FROM_FILE_MAX_AGE_H = 24;

const run: SqlRunner = (sql, params) => prismaDirect.$queryRawUnsafe(sql, ...params);

async function alertPhone(message: string) {
  if (!write) return;
  await notifyNtfy({ title: "Resell · Companys", message, priority: "high", tags: ["warning"], dedupeKey: "companys-read" });
}

function keptRead(): CompanysRead {
  const read = JSON.parse(fs.readFileSync(path.join(companysDataDir(), "catalog.json"), "utf8")) as CompanysRead;
  const hours = (Date.now() - Date.parse(read.finishedAt)) / 3_600_000;
  if (write && hours > FROM_FILE_MAX_AGE_H) throw new Error(`the kept read is ${Math.round(hours)} h old: read the shop again`);
  return read;
}

async function main() {
  const fromFile = has("--from-file");
  const read = fromFile
    ? keptRead()
    : await readCompanysCatalog({
        maxProducts,
        onProgress: (done, total, failed) => console.log(`[companys] ${done} / ${total} read, ${failed} to retry`),
      });
  const health = companysHealth(read, fromFile ? null : lastCompleteCompanysRead()?.products ?? null);
  const file = fromFile ? null : saveCompanysRead(read, health);
  const selection = selectCompanysOffers(read.products);
  const stored = write
    ? await storeScrapedOffers(run, COMPANYS_SUPPLIER_KEY, {
        offers: selection.offers,
        notOffered: selection.notOffered,
        complete: health.complete,
      })
    : null;

  console.log(
    JSON.stringify(
      {
        file,
        minutes: Math.round((Date.parse(read.finishedAt) - Date.parse(read.startedAt)) / 6_000) / 10,
        discovery: read.discovery,
        gone: read.gone.length,
        failed: read.failed.length,
        failedExamples: read.failed.slice(0, 5),
        resumed: read.resumed,
        health,
        offers: selection.offers.length,
        refused: selection.refused,
        stored,
      },
      null,
      2
    )
  );
  if (!health.complete) {
    process.exitCode = 2;
    await alertPhone(`Lecture incomplète : ${health.reasons.join(" ; ")}. Rien n'est retiré de la vente sans l'avoir vu.`);
  }
}

main()
  .catch(async (error) => {
    console.error("[companys] failed:", error);
    process.exitCode = 1;
    await alertPhone(`Lecture arrêtée : ${String((error as Error)?.message ?? error).slice(0, 200)}`);
  })
  .finally(() => prismaDirect.$disconnect().catch(() => undefined));
