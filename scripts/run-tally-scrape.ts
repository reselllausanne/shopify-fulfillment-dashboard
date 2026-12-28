/**
 * Daily read of the Tally Weijl shop (a few seconds).
 *
 *   npx tsx scripts/run-tally-scrape.ts            read everything, check it, keep it in .data/tally
 *   npx tsx scripts/run-tally-scrape.ts --write    … and update prices and stock in the catalogue tables
 *
 * Exit code 0 = complete, 2 = the read failed its checks, 1 = crash. 1 and 2 ring the phone when run with --write.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { prismaDirect } from "@/app/lib/prisma";
import { storeScrapedOffers, type SqlRunner } from "@/app/lib/scrapedShop";
import { readTallyCatalog, selectTallyOffers, TALLY_SUPPLIER_KEY, tallyHealth, type TallyHealth, type TallyRead } from "@/app/lib/tally";
import { notifyNtfy } from "@/lib/notify/ntfy";

const write = process.argv.includes("--write");
const DIR = path.resolve(process.env.SCRAPER_TLY_DATA_DIR || path.join(process.cwd(), ".data", "tally"));
/** The shop rebuilds its list at night: a read that fell on that moment is done again a little later. */
const TRY_AGAIN_AFTER_MS = [60_000, 300_000];

const run: SqlRunner = (sql, params) => prismaDirect.$queryRawUnsafe(sql, ...params);

async function alertPhone(message: string) {
  if (!write) return;
  await notifyNtfy({ title: "Resell · Tally Weijl", message, priority: "high", tags: ["warning"], dedupeKey: "tally-read" });
}

function lastCompleteProducts(): number | null {
  try {
    return (JSON.parse(fs.readFileSync(path.join(DIR, "last-complete.json"), "utf8")) as { products: number }).products;
  } catch {
    return null;
  }
}

async function readChecked(): Promise<{ read: TallyRead; health: TallyHealth }> {
  for (let attempt = 0; ; attempt++) {
    const wait = TRY_AGAIN_AFTER_MS[attempt];
    try {
      const read = await readTallyCatalog();
      const health = tallyHealth(read, lastCompleteProducts());
      if (health.complete || !wait) return { read, health };
      console.log(`[tally] not complete (${health.reasons.join("; ")}), again in ${wait / 1000} s`);
    } catch (error) {
      if (!wait) throw error;
      console.log(`[tally] ${String((error as Error)?.message ?? error)}, again in ${wait / 1000} s`);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

async function main() {
  const { read, health } = await readChecked();
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, health.complete ? "catalog.json" : "catalog-refused.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...read, health }));
  fs.renameSync(`${file}.tmp`, file);
  if (health.complete) {
    fs.writeFileSync(path.join(DIR, "last-complete.json"), JSON.stringify({ finishedAt: read.finishedAt, products: health.products }));
  }
  const { offers, notOffered, refused } = selectTallyOffers(read.products);
  const stored = write
    ? await storeScrapedOffers(run, TALLY_SUPPLIER_KEY, { offers, notOffered, complete: health.complete })
    : null;
  console.log(JSON.stringify({ file, refreshedAt: read.refreshedAt, secondList: read.secondList, health, offers: offers.length, refused, stored }, null, 2));
  if (!health.complete) {
    process.exitCode = 2;
    await alertPhone(`Lecture incomplète : ${health.reasons.join(" ; ")}. Rien n'est retiré de la vente sans l'avoir vu.`);
  }
}

main()
  .catch(async (error) => {
    console.error("[tally] failed:", error);
    process.exitCode = 1;
    await alertPhone(`Lecture arrêtée : ${String((error as Error)?.message ?? error).slice(0, 200)}`);
  })
  .finally(() => prismaDirect.$disconnect().catch(() => undefined));
