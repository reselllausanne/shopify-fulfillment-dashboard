#!/usr/bin/env npx tsx
/**
 * Adds the missing colour of our sneakers to the Google feeds
 * (see adsanalytics/merchant/feedColorJob.ts).
 *
 *   npx tsx scripts/google-feed-colors.ts                    # counts only, sends nothing
 *   npx tsx scripts/google-feed-colors.ts --apply            # sends everything missing
 *   npx tsx scripts/google-feed-colors.ts --apply --max=500 --log=/path/sent.txt
 *
 * --log: offers already sent are written there and skipped by the next run
 * (Google takes some hours to stop reporting them as missing).
 */
import "dotenv/config";
import fs from "node:fs";
import {
  COLOR_FEEDS,
  planColorWrites,
  readColorways,
  readOffersWithoutColor,
  sendColors,
} from "@/adsanalytics/merchant/feedColorJob";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main() {
  const apply = process.argv.includes("--apply");
  const max = Number(arg("max") ?? Infinity);
  const perSecond = Number(arg("per-second") ?? 300);
  const category = arg("category") ?? "sneakers";
  const log = arg("log");
  const done = new Set(log && fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  let failures = 0;

  const colorways = await readColorways();
  for (const [feedLabel, language] of Object.entries(COLOR_FEEDS)) {
    const offers = await readOffersWithoutColor(feedLabel, category);
    const { writes, withoutColor, alreadySent } = planColorWrites(offers, colorways, language, done);
    console.log(JSON.stringify({ feedLabel, missing: offers.length, toSend: writes.length, withoutColor, alreadySent }));
    if (!apply) continue;

    const out = log ? fs.createWriteStream(log, { flags: "a" }) : null;
    const result = await sendColors(writes.slice(0, max), feedLabel, language, {
      perSecond,
      concurrency: 200,
      onSent: (offerId) => out?.write(`${offerId}\n`),
      onProgress: (sent, failed) => console.log(`${new Date().toISOString()} sent ${sent} failed ${failed}`),
    });
    if (out) await new Promise((resolve) => out.end(resolve));
    console.log(JSON.stringify({ feedLabel, ...result }));
    failures += result.failed;
  }
  if (!apply) console.log("counts only (add --apply to send)");
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
