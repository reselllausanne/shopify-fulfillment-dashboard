/**
 * One pass of the warehouse → channel mirror BY HAND, for a warehouse that still runs on its own database: the
 * pairs are counted there (READ ONLY) and the result is written into WarehouseChannelStock of ANOTHER database
 * (the main one), the only table this script writes, with its heartbeat row. It never tells a channel anything:
 * the main server's worker publishes the marked rows when its switch WAREHOUSE_GALAXUS_MIRROR is « live ».
 *
 *   TARGET_URL=<main DIRECT_URL> [WAREHOUSE_URL=<warehouse db>] \
 *     npx tsx scripts/warehouse/galaxus-mirror-write.ts [--apply] [--watch 120]
 *
 *   without --apply   nothing is written: the pass says what it would write
 *   --watch <s>       repeat every <s> seconds (never under 60), until stopped
 *
 * When the warehouse tables live in the main database, none of this is needed: the worker does both steps itself.
 */
import { Pool } from "pg";
import { isLocalDatabaseUrl, readOnlyQuery, transactionPoolerReason } from "@/lib/localChannelMirror";
import type { Query } from "@/lib/warehouseChannelStock/load";
import { runWarehouseChannelMirror, type Exec } from "@/lib/warehouseChannelStock/mirror";

const WAREHOUSE_URL = process.env.WAREHOUSE_URL ?? "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live";
const TARGET_URL = (process.env.TARGET_URL ?? "").trim();
const APPLY = process.argv.includes("--apply");
const watchAt = process.argv.indexOf("--watch");
const WATCH_S = watchAt > 0 ? Math.max(Number(process.argv[watchAt + 1]) || 120, 60) : 0;

function pool(url: string): Pool {
  const pooler = transactionPoolerReason(url);
  if (pooler) throw new Error(`refuse a transaction pooler (${pooler}); use the direct/session URL`);
  return new Pool({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: isLocalDatabaseUrl(url) ? undefined : { rejectUnauthorized: false },
    max: 1,
    connectionTimeoutMillis: 10_000,
    options: "-c statement_timeout=20000",
  });
}

/** The two tables of the mirror, and nothing else, belong to the target. */
const MIRROR_TABLE = /"WarehouseChannelStock(Meta)?"/;
const ONLY_MIRROR_WRITE = /^\s*(INSERT INTO|UPDATE)\s+"WarehouseChannelStock(Meta)?"/;

async function main() {
  if (!TARGET_URL) throw new Error("TARGET_URL is not set (the database that holds WarehouseChannelStock)");
  if (TARGET_URL.replace(/\?.*$/, "") === WAREHOUSE_URL.replace(/\?.*$/, "")) throw new Error("TARGET_URL is the warehouse database: the worker does this by itself there");
  const warehouse = pool(WAREHOUSE_URL);
  const target = pool(TARGET_URL);
  const onTarget = (sql: string, params: unknown[]) =>
    MIRROR_TABLE.test(sql) || sql.includes('"VariantMapping"') || (sql.includes("to_regclass") && String(params[0]).includes("WarehouseChannelStock"));
  const q: Query = async <T>(sql: string, params: unknown[] = []) => (await readOnlyQuery(onTarget(sql, params) ? target : warehouse, sql, params)).rows as T[];
  const exec: Exec = async (sql, params = []) => {
    if (!ONLY_MIRROR_WRITE.test(sql)) throw new Error("refused: a write outside WarehouseChannelStock");
    if (!APPLY) return 0;
    return (await target.query(sql, params as unknown[])).rowCount ?? 0;
  };
  try {
    for (;;) {
      // « shadow »: count and write, never push. Publishing is the main server's decision.
      const r = await runWarehouseChannelMirror({ q, exec, env: { ...process.env, WAREHOUSE_GALAXUS_MIRROR: "shadow" } });
      const line = r.skipped ?? r.refused ??
        `${r.units} paires sur place, ${r.publishedUnits} à publier sur ${r.rows} codes-barres (${r.heldUnits} retenues, ${r.rowsNotInCatalog} codes-barres hors catalogue), ` +
        `${r.written} ligne(s) ${APPLY ? "écrite(s)" : "à écrire (rien écrit sans --apply)"}, ${r.changedGtins.length} changement(s) pour le canal`;
      console.log(`${new Date().toISOString()} ${line}`);
      if (!WATCH_S) break;
      await new Promise((resolve) => setTimeout(resolve, WATCH_S * 1000));
    }
  } finally {
    await Promise.all([warehouse.end().catch(() => undefined), target.end().catch(() => undefined)]);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
