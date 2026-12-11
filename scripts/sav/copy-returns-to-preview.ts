/**
 * Copies the return files (marketplace_returns) and the SAV tasks of the same orders (SavTask) from PRODUCTION into a
 * LOCAL preview database, so « Suivi des retours » / « À remettre à plat » show real returns on a Mac.
 *
 *   PREVIEW_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_preview \
 *   npx tsx scripts/sav/copy-returns-to-preview.ts [--dry-run]
 *
 * Source: DIRECT_URL of the main checkout's .env (or SOURCE_ENV_FILE), read by name and never printed. Session mode
 * only (port 5432): the transaction pooler (6543 / pgbouncer=true) is refused, because a read-only session through
 * it poisons the shared backends (incident 2026-12-10). Every query runs in its own READ ONLY transaction.
 * Target: PREVIEW_DATABASE_URL, which must point to 127.0.0.1; anything else is refused before connecting.
 * Upsert by id: running it again refreshes the copy. Only the columns both databases have are copied.
 *
 * The preview app pointed at this copy must run with SHOPIFY_READ_ONLY=1 (it still reads the real shop).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import pg, { Client } from "pg";

// Times are copied as written, never converted through the Mac's time zone (naive timestamps came back 1 h early).
pg.types.setTypeParser(1114, (s: string) => s);
pg.types.setTypeParser(1184, (s: string) => s);
pg.types.setTypeParser(1082, (s: string) => s);

const DRY = process.argv.includes("--dry-run");

function mainEnvFile(): string {
  if (process.env.SOURCE_ENV_FILE) return resolve(process.env.SOURCE_ENV_FILE);
  // The main checkout, also from a worktree: the parent of the shared .git directory.
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  return join(dirname(common), ".env");
}

function directUrlOf(file: string): string {
  if (!existsSync(file)) throw new Error(`Pas de fichier .env : ${file}`);
  const line = readFileSync(file, "utf8").split("\n").filter((l) => /^\s*DIRECT_URL\s*=/.test(l)).pop();
  if (!line) throw new Error(`Pas de DIRECT_URL dans ${file}.`);
  return line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
}

export function checkSource(raw: string): URL {
  const u = new URL(raw);
  if (u.port === "6543" || u.searchParams.get("pgbouncer") === "true") {
    throw new Error("Source : pooler de transactions (6543 / pgbouncer) refusé. DIRECT_URL en mode session (port 5432) seulement.");
  }
  if ((u.port || "5432") !== "5432") throw new Error(`Source : port ${u.port} refusé (5432 seulement).`);
  return u;
}

export function checkTarget(raw: string | undefined): URL {
  if (!raw) throw new Error("PREVIEW_DATABASE_URL manquant.");
  const u = new URL(raw);
  if (u.hostname !== "127.0.0.1") throw new Error(`Cible refusée (${u.hostname}) : seule une base locale 127.0.0.1 est acceptée.`);
  return u;
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

type Col = { name: string; type: string };

async function columns(db: Client, table: string): Promise<Col[]> {
  const r = await db.query(
    `select column_name n, data_type t from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`,
    [table],
  );
  return r.rows.map((x) => ({ name: x.n, type: x.t }));
}

/** One READ ONLY transaction per query on the source. */
async function readOnly<T extends pg.QueryResultRow>(db: Client, sql: string, params: unknown[] = []): Promise<T[]> {
  await db.query("BEGIN READ ONLY");
  try {
    await db.query("SET LOCAL statement_timeout = '60s'");
    const r = await db.query<T>(sql, params);
    await db.query("COMMIT");
    return r.rows;
  } catch (e) {
    await db.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

async function upsert(target: Client, table: string, cols: Col[], rows: Record<string, unknown>[]) {
  if (!rows.length) return 0;
  const names = cols.map((c) => c.name);
  const updates = names.filter((n) => n !== "id").map((n) => `${q(n)} = excluded.${q(n)}`).join(", ");
  let n = 0;
  for (const row of rows) {
    const values = cols.map((c) => {
      const v = row[c.name];
      if (v === null || v === undefined) return null;
      return c.type === "json" || c.type === "jsonb" ? JSON.stringify(v) : v;
    });
    const params = names.map((_, i) => `$${i + 1}`).join(", ");
    await target.query(`insert into ${q(table)} (${names.map(q).join(", ")}) values (${params}) on conflict (id) do update set ${updates}`, values);
    n += 1;
  }
  return n;
}

async function main() {
  const targetUrl = checkTarget(process.env.PREVIEW_DATABASE_URL);
  const envFile = mainEnvFile();
  const sourceUrl = checkSource(directUrlOf(envFile));
  console.log(`Source : production (DIRECT_URL de ${envFile}, mode session, lecture seule).`);
  console.log(`Cible  : ${targetUrl.hostname}:${targetUrl.port}${targetUrl.pathname}${DRY ? " (essai, rien n'est écrit)" : ""}`);

  const source = new Client({ connectionString: sourceUrl.toString().replace(/\?.*$/, ""), ssl: { rejectUnauthorized: false } });
  const target = new Client({ connectionString: targetUrl.toString() });
  await source.connect();
  await target.connect();
  try {
    const out: Record<string, number> = {};
    const returnCols = await columns(target, "marketplace_returns");
    const sourceReturnCols = new Set((await columns(source, "marketplace_returns")).map((c) => c.name));
    const rCols = returnCols.filter((c) => sourceReturnCols.has(c.name));
    const returns = await readOnly<Record<string, unknown>>(
      source,
      `select ${rCols.map((c) => q(c.name)).join(", ")} from marketplace_returns order by "createdAt"`,
    );
    const orders = [...new Set(returns.flatMap((r) => { const o = String(r.externalOrderId ?? ""); return [o, o.replace(/^#/, ""), `#${o.replace(/^#/, "")}`]; }))];

    const taskCols = await columns(target, "SavTask");
    const sourceTaskCols = new Set((await columns(source, "SavTask")).map((c) => c.name));
    const tCols = taskCols.filter((c) => sourceTaskCols.has(c.name));
    const tasks = orders.length
      ? await readOnly<Record<string, unknown>>(source, `select ${tCols.map((c) => q(c.name)).join(", ")} from "SavTask" where "orderName" = any($1)`, [orders])
      : [];

    console.log(`Lu : ${returns.length} dossiers de retour, ${tasks.length} tâches SAV.`);
    if (DRY) return;
    await target.query("BEGIN");
    try {
      out.marketplace_returns = await upsert(target, "marketplace_returns", rCols, returns);
      out.SavTask = await upsert(target, "SavTask", tCols, tasks);
      await target.query("COMMIT");
    } catch (e) {
      await target.query("ROLLBACK");
      throw e;
    }
    console.log(`Écrit dans la copie locale : ${out.marketplace_returns} dossiers, ${out.SavTask} tâches.`);
  } finally {
    await source.end().catch(() => {});
    await target.end().catch(() => {});
  }
}

if (process.argv[1] && /copy-returns-to-preview/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
