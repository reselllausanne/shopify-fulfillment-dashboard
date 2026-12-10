/**
 * Safety copy of the local warehouse stock into ONE table of the main database:
 * warehouse_backup.snapshot (own schema: the app and Prisma never read it, Supabase does not expose it).
 * Each run adds a dated snapshot. The local database is only read.
 *
 *   BACKUP_TARGET_URL=<main DIRECT_URL> npx tsx scripts/warehouse/backup-to-main-db.ts push [--apply]
 *   BACKUP_TARGET_URL=<main DIRECT_URL> RESTORE_URL=<EMPTY, migrated, LOCAL database> \
 *     npx tsx scripts/warehouse/backup-to-main-db.ts restore
 */
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const LOCAL = /@(127\.0\.0\.1|localhost)[:/]/;
const SOURCE_URL = process.env.SOURCE_URL ?? "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live";
const JOURNAL_DIR = process.env.WAREHOUSE_LABEL_JOURNAL_DIR ?? join(homedir(), ".cache/resell-warehouse-journal-live");

const client = (url: string) =>
  new Client({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: LOCAL.test(url) ? undefined : { rejectUnauthorized: false },
    options: "-c statement_timeout=60000 -c lock_timeout=5000 -c timezone=UTC",
  });

const fingerprint = (rows: string) =>
  `select count(*)::int n, md5(coalesce(string_agg(j, E'\\n' order by j collate "C"), '')) h from (${rows}) q`;

async function tablesOf(db: Client): Promise<string[]> {
  const r = await db.query(
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1"
  );
  return r.rows.map((x) => x.table_name as string);
}

async function push(target: Client, apply: boolean) {
  const source = client(SOURCE_URL);
  await source.connect();
  await source.query("begin transaction isolation level repeatable read read only");
  const batches: { name: string; rows: string[]; hash: string | null }[] = [];
  for (const t of await tablesOf(source)) {
    const rows = (await source.query(`select to_jsonb(x)::text j from public."${t}" x`)).rows.map((r) => r.j as string);
    if (!rows.length) continue;
    const f = await source.query(fingerprint(`select to_jsonb(x)::text j from public."${t}" x`));
    batches.push({ name: t, rows, hash: f.rows[0].h });
  }
  await source.query("rollback");
  await source.end();
  for (const file of readdirSync(JOURNAL_DIR).filter((f) => f.endsWith(".jsonl"))) {
    const rows = readFileSync(join(JOURNAL_DIR, file), "utf8")
      .split("\n")
      .filter((l) => l.trim());
    batches.push({ name: `journal:${file}`, rows, hash: null });
  }
  const total = batches.reduce((n, b) => n + b.rows.length, 0);
  console.log(`${batches.length} sources, ${total} lignes`);
  if (!apply) return console.log("Essai à blanc : rien écrit (--apply pour copier).");

  const takenAt = new Date().toISOString();
  await target.query("begin");
  await target.query("create schema if not exists warehouse_backup");
  await target.query(
    "create table if not exists warehouse_backup.snapshot (id bigserial primary key, taken_at timestamptz not null, source_table text not null, data jsonb not null)"
  );
  for (const b of batches) {
    for (let i = 0; i < b.rows.length; i += 500) {
      await target.query(
        "insert into warehouse_backup.snapshot (taken_at, source_table, data) select $1, $2, x::jsonb from unnest($3::text[]) x",
        [takenAt, b.name, b.rows.slice(i, i + 500)]
      );
    }
    const f = await target.query(
      fingerprint("select data::text j from warehouse_backup.snapshot where taken_at = $1 and source_table = $2"),
      [takenAt, b.name]
    );
    if (f.rows[0].n !== b.rows.length || (b.hash && f.rows[0].h !== b.hash)) {
      await target.query("rollback");
      throw new Error(`Copie différente de l'original pour ${b.name} : rien n'a été écrit.`);
    }
  }
  await target.query("commit");
  console.log(`Copie ${takenAt} écrite et identique à l'original.`);
}

async function restore(target: Client) {
  const url = process.env.RESTORE_URL ?? "";
  if (!LOCAL.test(url)) throw new Error("RESTORE_URL doit être une base locale.");
  const db = client(url);
  await db.connect();
  if ((await db.query('select count(*)::int n from "WarehouseUnit"')).rows[0].n > 0) {
    throw new Error("La base de destination contient déjà du stock : refus.");
  }
  const takenAt = (await target.query("select max(taken_at)::text t from warehouse_backup.snapshot")).rows[0].t;
  const names = (
    await target.query(
      "select distinct source_table s from warehouse_backup.snapshot where taken_at = $1 and source_table not like 'journal:%' and source_table <> '_prisma_migrations'",
      [takenAt]
    )
  ).rows.map((r) => r.s as string);

  await db.query("begin");
  await db.query("set local session_replication_role = replica"); // no guard triggers while reloading history
  await db.query(`truncate ${names.map((n) => `public."${n}"`).join(", ")} cascade`);
  let different = 0;
  for (const t of names) {
    const cols = (
      await db.query(
        "select column_name c from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position",
        [t]
      )
    ).rows.map((r) => `"${r.c}"`);
    const rows = (
      await target.query("select data::text j from warehouse_backup.snapshot where taken_at = $1 and source_table = $2", [takenAt, t])
    ).rows.map((r) => r.j as string);
    for (let i = 0; i < rows.length; i += 500) {
      await db.query(
        `insert into public."${t}" (${cols}) overriding system value select ${cols.map((c) => `r.${c}`)} from unnest($1::text[]) x, jsonb_populate_record(null::public."${t}", x::jsonb) r`,
        [rows.slice(i, i + 500)]
      );
    }
    for (const c of cols) {
      const seq = (await db.query("select pg_get_serial_sequence($1, $2) s", [`public."${t}"`, c.slice(1, -1)])).rows[0].s;
      if (seq) await db.query(`select setval($1, (select coalesce(max(${c}), 1) from public."${t}"))`, [seq]);
    }
    const expected = await target.query(
      fingerprint("select data::text j from warehouse_backup.snapshot where taken_at = $1 and source_table = $2"),
      [takenAt, t]
    );
    const got = await db.query(fingerprint(`select to_jsonb(x)::text j from public."${t}" x`));
    if (got.rows[0].h !== expected.rows[0].h) {
      different++;
      console.log(`Différence : ${t} (${got.rows[0].n}/${expected.rows[0].n})`);
    }
  }
  if (different) {
    await db.query("rollback");
    throw new Error(`${different} table(s) différente(s) : restauration annulée.`);
  }
  await db.query("commit");
  await db.end();
  console.log(`Copie ${takenAt} restaurée : ${names.length} tables identiques.`);
}

async function main() {
  const url = process.env.BACKUP_TARGET_URL ?? "";
  const mode = process.argv[2];
  if (!url || (mode !== "push" && mode !== "restore")) throw new Error("usage : voir l'en-tête du fichier.");
  const target = client(url);
  await target.connect();
  try {
    if (mode === "push") await push(target, process.argv.includes("--apply"));
    else await restore(target);
  } finally {
    await target.end();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
