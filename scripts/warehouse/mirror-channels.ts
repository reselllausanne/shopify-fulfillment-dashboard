/**
 * One pass of the channel mirror (lib/localChannelMirror.ts) by hand: the orders and StockX tracking the main
 * database changed, copied into the local warehouse database. The app started by scripts/warehouse/live-server.sh
 * does the same by itself every 10 minutes.
 *
 *   WAREHOUSE_CHANNEL_MIRROR_URL=<main database, read only> \
 *   DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live \
 *   npx tsx scripts/warehouse/mirror-channels.ts [--days 3]
 *
 * Refuses a non-local DATABASE_URL. Never writes to the main database.
 */
import { closeMirrorPools, mirrorChannelsOnce } from "@/lib/localChannelMirror";

async function main() {
  const sourceUrl = process.env.WAREHOUSE_CHANNEL_MIRROR_URL?.trim();
  const targetUrl = process.env.DATABASE_URL ?? "";
  if (!sourceUrl) throw new Error("WAREHOUSE_CHANNEL_MIRROR_URL is not set");
  const i = process.argv.indexOf("--days");
  const days = i > 0 ? Number(process.argv[i + 1]) : 3;
  if (!(days > 0)) throw new Error("--days must be a positive number");
  const report = await mirrorChannelsOnce({ sourceUrl, targetUrl, since: new Date(Date.now() - days * 86_400_000) });
  for (const [table, t] of Object.entries(report.tables)) {
    console.log(`${table.padEnd(22)} read ${t.read}  written ${t.written}${t.skipped ? `  refused ${t.skipped}` : ""}${t.note ? `  (${t.note})` : ""}`);
  }
  console.log(`done in ${report.ms} ms`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  })
  .finally(() => closeMirrorPools());
