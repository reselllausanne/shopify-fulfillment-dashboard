#!/usr/bin/env npx tsx
/**
 * Sends the exact shop price of our sneakers to the French Google feed
 * (see adsanalytics/merchant/feedPriceJob.ts).
 *
 *   npx tsx scripts/google-feed-prices.ts --since-hours=4            # counts only, sizes changed in the last 4 h
 *   npx tsx scripts/google-feed-prices.ts --full                     # counts only, whole shop
 *   npx tsx scripts/google-feed-prices.ts --since-hours=4 --apply    # sends the differences
 *
 * To go back to the Simprosys prices: take PRICE_SOURCE out of the default
 * rule of the French primary source in Merchant Center.
 */
import "dotenv/config";
import {
  PRICE_FEEDS,
  planPriceWrites,
  readGooglePrices,
  readShopPrices,
  sendPrices,
} from "@/adsanalytics/merchant/feedPriceJob";
import { notifyNtfy } from "@/lib/notify/ntfy";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main() {
  const apply = process.argv.includes("--apply");
  const full = process.argv.includes("--full");
  const sinceHours = Number(arg("since-hours") ?? 4);
  const max = Number(arg("max") ?? Infinity);
  const perSecond = Number(arg("per-second") ?? 300);
  const since = full ? null : new Date(Date.now() - sinceHours * 3_600_000);

  let failures = 0;
  for (const feed of PRICE_FEEDS) {
    // Google first: a shop price that moves meanwhile is newer than what we compare it with, never older.
    const [google, shop] = await Promise.all([
      readGooglePrices(feed, arg("category") ?? "sneakers"),
      readShopPrices(feed, since),
    ]);
    const { writes, exact, notRead } = planPriceWrites(google, shop);
    console.log(
      JSON.stringify({ feed: feed.feedLabel, atGoogle: google.size, readInShop: shop.size, exact, toSend: writes.length, notRead })
    );
    if (google.size === 0 || shop.size === 0) throw new Error(`${feed.feedLabel}: nothing read, nothing sent`);
    if (!apply) continue;
    const result = await sendPrices(writes.slice(0, max), feed, {
      perSecond,
      concurrency: 200,
      onProgress: (sent, failed) => console.log(`${new Date().toISOString()} sent ${sent} failed ${failed}`),
    });
    console.log(JSON.stringify({ feed: feed.feedLabel, ...result }));
    failures += result.failed;
  }
  if (!apply) console.log("counts only (add --apply to send)");
  if (failures > 0) throw new Error(`${failures} prices refused by Google`);
}

main()
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(err);
    // Our prices win over Simprosys, so a job that stops leaves old prices in the ads.
    if (process.argv.includes("--apply")) {
      await notifyNtfy({
        title: "Prix France chez Google",
        message: `Mise à jour en échec : ${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
        priority: "high",
        dedupeKey: "google-feed-prices-failed",
      }).catch(() => undefined);
    }
    process.exit(1);
  });
