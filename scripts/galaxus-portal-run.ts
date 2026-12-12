/**
 * Runs the daily Galaxus portal download now: downloads the two lists, compares them with our base and
 * closes there the positions Galaxus no longer expects (unless --no-close or GALAXUS_PORTAL_AUTOCLOSE=0).
 *
 *   npx tsx scripts/galaxus-portal-run.ts [--no-close]
 */
import { downloadAndCompare } from "@/lib/galaxus/portalDownload";

async function main() {
  if (process.argv.includes("--no-close")) process.env.GALAXUS_PORTAL_AUTOCLOSE = "0";
  const s = await downloadAndCompare(new Date());
  console.log(JSON.stringify({
    day: s.day,
    positions: s.exportPositions,
    differences: s.differences,
    closed: s.closed ?? null,
    closeSkipped: s.closeSkipped ?? null,
    groups: s.groups.map((g) => ({ key: g.key, count: g.diffs.length })),
  }, null, 2));
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
