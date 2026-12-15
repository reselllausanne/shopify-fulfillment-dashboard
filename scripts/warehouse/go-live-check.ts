/**
 * Read-only check before the labelled stock moves from this Mac to the main database: what exists on each
 * side, what would have to be created, what would collide. Writes nothing anywhere.
 *
 *   MAIN_URL=<main DIRECT_URL> [SOURCE_URL=<warehouse db>] npx tsx scripts/warehouse/go-live-check.ts
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

const LOCAL = /@(127\.0\.0\.1|localhost)[:/]/;
const SOURCE_URL = process.env.SOURCE_URL ?? "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live";
const MAIN_URL = process.env.MAIN_URL ?? "";

const client = (url: string) =>
  new Client({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: LOCAL.test(url) ? undefined : { rejectUnauthorized: false },
    options: "-c statement_timeout=30000 -c default_transaction_read_only=on",
  });

async function main() {
  if (!MAIN_URL) throw new Error("MAIN_URL manquant (DIRECT_URL de la base principale).");
  const local = client(SOURCE_URL);
  const prod = client(MAIN_URL);
  await local.connect();
  await prod.connect();
  const out: string[] = [];
  const todo: string[] = [];
  try {
    // 1. Tables and migrations.
    const expected = readdirSync(join(__dirname, "../../prisma/migrations")).filter((n) => /_(warehouse|sav)_/.test(n) && n >= "20261128040000_warehouse_lot1").sort();
    const applied = new Set((await prod.query(`select migration_name from _prisma_migrations where finished_at is not null and rolled_back_at is null`)).rows.map((r) => r.migration_name as string));
    const pending = expected.filter((n) => !applied.has(n));
    const prodTables = (await prod.query(`select table_name from information_schema.tables where table_schema = 'public' and (table_name like 'Warehouse%' or table_name like 'Sav%') order by 1`)).rows.map((r) => r.table_name as string);
    const localTables = (await local.query(`select table_name from information_schema.tables where table_schema = 'public' and table_name like 'Warehouse%' order by 1`)).rows.map((r) => r.table_name as string);
    out.push(`Tables de l'entrepôt : ${localTables.length} sur ce Mac ; entrepôt et SAV en production : ${prodTables.length}${prodTables.length ? ` (${prodTables.join(", ")})` : ""}.`);
    out.push(`Migrations de l'entrepôt et du SAV à passer en production : ${pending.length} sur ${expected.length}.`);
    if (pending.length) todo.push(`Passer ${pending.length} migrations (ajouts seulement) : ${pending[0]} … ${pending[pending.length - 1]}.`);
    // Tables the pending migrations create: one of them already in production would be a real collision.
    const created = new Set<string>();
    for (const name of pending) {
      const sql = readFileSync(join(__dirname, "../../prisma/migrations", name, "migration.sql"), "utf8");
      for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"([A-Za-z_]+)"/g)) created.add(m[1]);
    }
    const clash = prodTables.filter((t) => created.has(t));
    if (clash.length) todo.push(`Table déjà présente en production alors que sa migration n'y est pas passée : ${clash.join(", ")} (à regarder avant de migrer).`);

    // 2. Stock on this Mac.
    const counts = (await local.query(`select "presence", count(*)::int n from "WarehouseUnit" group by 1 order by 2 desc`)).rows;
    out.push(`Paires sur ce Mac : ${counts.map((c) => `${c.presence} ${c.n}`).join(", ")}.`);
    if (prodTables.includes("WarehouseUnit")) {
      const n = (await prod.query(`select count(*)::int n from "WarehouseUnit"`)).rows[0].n as number;
      out.push(`Paires déjà en production : ${n}.`);
      if (n > 0) todo.push("La production contient déjà des paires : ne pas recharger par-dessus, comparer d'abord.");
    }

    // 3. Partners: the only shared table the warehouse data points to.
    const lp = (await local.query(`
      select p."id", p."key", p."name", (select count(*)::int from "WarehouseUnit" u where u."ownerPartnerId" = p."id") as units
      from "Partner" p order by p."key"`)).rows;
    const pp = (await prod.query(`select "id", "key" from "Partner"`)).rows;
    const byKey = new Map(pp.map((p) => [String(p.key).toUpperCase(), p]));
    const byId = new Map(pp.map((p) => [p.id, p]));
    for (const p of lp) {
      const sameKey = byKey.get(String(p.key).toUpperCase());
      const sameId = byId.get(p.id);
      if (sameKey && sameKey.id === p.id) out.push(`Partenaire ${p.key} : déjà en production, même identifiant.`);
      else if (sameKey) {
        out.push(`Partenaire ${p.key} (${p.units} paires ici) : existe en production sous un autre identifiant.`);
        todo.push(`Rattacher les données de ${p.key} à l'identifiant de production (${p.units} paires concernées).`);
      } else if (sameId) {
        out.push(`Partenaire ${p.key} : son identifiant est déjà pris en production par ${sameId.key}.`);
        todo.push(`Donner un nouvel identifiant à ${p.key} avant le transfert.`);
      } else {
        out.push(`Partenaire ${p.key} (${p.units} paires ici) : absent de la production.`);
        todo.push(`Créer le partenaire ${p.key} en production avec le même identifiant.`);
      }
    }

    // 4. Anything else on this Mac that is not warehouse data.
    const other = (
      await local.query(`
        select table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text::int as n
        from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE' and table_name not like 'Warehouse%' and table_name not in ('_prisma_migrations', 'Partner')`)
    ).rows.filter((r) => r.n > 0);
    out.push(other.length ? `Autres tables remplies sur ce Mac : ${other.map((r) => `${r.table_name} (${r.n})`).join(", ")}.` : "Aucune autre table remplie sur ce Mac : seuls l'entrepôt et les partenaires sont à transférer.");

    // 5. Safety copy.
    const snap = await prod.query(`select to_regclass('warehouse_backup.snapshot') as t`);
    if (snap.rows[0].t) {
      const s = (await prod.query(`select max(taken_at) as at, count(*) filter (where source_table = 'WarehouseUnit')::int as units from warehouse_backup.snapshot where taken_at = (select max(taken_at) from warehouse_backup.snapshot)`)).rows[0];
      const now = (await local.query(`select count(*)::int n, max("updatedAt") as at from "WarehouseUnit"`)).rows[0];
      out.push(`Copie de sécurité en production : ${new Date(s.at).toISOString()} (${s.units} paires). Sur ce Mac : ${now.n} paires, dernière modification ${new Date(now.at).toISOString()}.`);
      if (new Date(now.at) > new Date(s.at) || now.n !== s.units) todo.push("Refaire la copie de sécurité (le stock a changé depuis) : scripts/warehouse/backup-to-main-db.ts push --apply.");
    } else {
      todo.push("Aucune copie de sécurité en production : scripts/warehouse/backup-to-main-db.ts push --apply.");
    }

    console.log(out.join("\n"));
    console.log(`\nÀ faire avant la mise en ligne (${todo.length}) :`);
    for (const t of todo) console.log(`  - ${t}`);
  } finally {
    await local.end();
    await prod.end();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
