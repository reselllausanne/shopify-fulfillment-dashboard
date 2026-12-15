/**
 * Loads a LOCAL warehouse database (the stock labelled on a Mac) into the SHARED database, public tables:
 * Warehouse*, OrderBook*, Sav* and the partners those rows point to. Dry run by default; --apply writes.
 *
 *   SOURCE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_test \
 *   TARGET_ENV_FILE=<path of the main .env>   (its DIRECT_URL is read by name, never printed; or TARGET_URL=<url>) \
 *   npx tsx scripts/warehouse/load-to-shared-db.ts [--apply] [--allow-nonempty] [--keep-target-seeds]
 *       [--skip 'OrderBook*,SavTask'] [--partner-map KEY=<target partner id>|KEY=create] [--quick] [--new-only]
 *
 *   --allow-nonempty     the target may hold rows the source does not have (they are left alone)
 *   --keep-target-seeds  a migration-made row edited on the Mac: keep the target's version instead of refusing
 *   --skip               tables left out (exact names, or a prefix followed by *)
 *   --partner-map        decide by hand where a partner goes (needed when only the letter case of the key differs)
 *   --quick              no catalogue report, no report on the other tables of the source
 *   --new-only           the shared database is the truth since go-live: a row it already holds under the same key
 *                        with another content is kept as it is there (listed), only rows it lacks are inserted.
 *                        A numbered row (bigint key, e.g. the label journal) with another content still refuses.
 *
 * What it guarantees:
 * - The source is only read (one REPEATABLE READ, READ ONLY transaction) and must be a local database.
 * - The target is reached by the direct connection only (port 5432): a transaction pooler (6543, pgbouncer=true)
 *   is refused. Without --apply the target transaction is READ ONLY.
 * - INSERT only: no UPDATE, no DELETE, no TRUNCATE (the identity triggers of the warehouse forbid them anyway).
 *   A row already in the target is never changed.
 * - One transaction. Every loaded row is read back and compared (md5 of the whole row) before COMMIT; any
 *   difference rolls everything back.
 * - Refuses to write when a target table holds rows the source cannot prove identical, unless --allow-nonempty
 *   (rows with the same key but another content always refuse). Re-running after a load inserts nothing.
 * - Partners are matched by their key: absent → created with the same id; present under another id → every
 *   column holding the old id is rewritten to the target id (foreign keys and plain columns).
 * - Rows every database gets from the migrations themselves (box rules by `seedKey`, depositor codes of existing
 *   partners) are matched by their natural key and the target row is kept.
 *
 * Exit code: 0 = nothing blocks (or load done and verified), 2 = something blocks, 1 = error.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";

// ── What is loaded ───────────────────────────────────────────────────────────────────────────────────────────
const LOAD_PATTERN = /^(Warehouse|OrderBook|Sav)/;
const PARTNER = "Partner";
/** Tables whose rows the migrations create in every database with random ids: natural key → the target row is kept. */
const SEEDED: Record<string, { naturalKey?: string }> = {
  WarehouseBoxRule: { naturalKey: "seedKey" },
  WarehouseDepositorCode: {},
};
/** Columns that differ by construction between two seeded rows that mean the same thing. */
const SEED_VOLATILE = new Set(["createdAt", "updatedAt"]);
/** Already written by the production app before this load (failed scans of the old screen): its rows never block. */
const SHARED_ALREADY = new Set(["WarehouseScanMiss"]);
const CHUNK = 500;

// ── Arguments ────────────────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const values = (name: string) =>
  argv.flatMap((a, i) => (a === name ? [argv[i + 1] ?? ""] : a.startsWith(`${name}=`) ? [a.slice(name.length + 1)] : []));
const APPLY = flag("--apply");
const ALLOW_NONEMPTY = flag("--allow-nonempty");
const KEEP_TARGET_SEEDS = flag("--keep-target-seeds");
const QUICK = flag("--quick");
const NEW_ONLY = flag("--new-only");
const SKIP = values("--skip").flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean);
const PARTNER_MAP = new Map(
  values("--partner-map").map((v) => {
    const i = v.indexOf("=");
    if (i < 1) throw new Error(`--partner-map attend CLÉ=<identifiant de la cible> ou CLÉ=create (reçu : ${v}).`);
    return [v.slice(0, i), v.slice(i + 1)] as [string, string];
  })
);
const skipped = (table: string) => SKIP.some((s) => (s.endsWith("*") ? table.startsWith(s.slice(0, -1)) : s === table));

// ── Connections ──────────────────────────────────────────────────────────────────────────────────────────────
type Endpoint = { url: string; local: boolean; label: string };

function endpoint(name: string, raw: string | undefined, mustBeLocal: boolean): Endpoint {
  if (!raw) throw new Error(`${name} manquant.`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${name} : adresse illisible.`);
  }
  if (u.port === "6543" || u.searchParams.get("pgbouncer") === "true") {
    throw new Error(`${name} : connexion par le pooler de transactions (port 6543 / pgbouncer) refusée. Donner la connexion directe (DIRECT_URL, port 5432).`);
  }
  const local = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
  const port = u.port || "5432";
  if (!local && port !== "5432") throw new Error(`${name} : seule la connexion directe (port 5432) est acceptée, port ${port} refusé.`);
  if (mustBeLocal && !local) throw new Error(`${name} doit être une base locale (127.0.0.1) : la source est le Mac, jamais la base partagée.`);
  const db = u.pathname.replace(/^\//, "");
  return { url: raw, local, label: local ? `${u.hostname}:${port}/${db}` : `base distante, port ${port}, ${db}` };
}

/** DIRECT_URL of an env file, read by name: the address never goes through the shell history or the screen. */
function directUrlOf(file: string): string {
  const line = readFileSync(file, "utf8").split("\n").filter((l) => /^\s*DIRECT_URL\s*=/.test(l)).pop();
  if (!line) throw new Error(`TARGET_ENV_FILE : pas de DIRECT_URL dans ${file}.`);
  return line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
}

const connect = async (e: Endpoint) => {
  // No session-level setting here: everything is SET LOCAL inside our own transaction, so nothing of this session
  // can leak to another client if the connection is ever handed over.
  const c = new Client({ connectionString: e.url.replace(/\?.*$/, ""), ssl: e.local ? undefined : { rejectUnauthorized: false } });
  await c.connect();
  return c;
};

const SESSION = `set local timezone = 'UTC'; set local extra_float_digits = 1; set local statement_timeout = '120s'`;

// ── Small helpers ────────────────────────────────────────────────────────────────────────────────────────────
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);
const TEXT_LIKE = /^(text|uuid|character varying(\(\d+\))?|character(\(\d+\))?)$/;

type Col = { name: string; type: string; notNull: boolean; hasDefault: boolean; generated: boolean };
type Meta = { cols: Col[]; pk: string[] };
type Fk = { table: string; cols: string[]; ref: string; refCols: string[] };
type Unique = { table: string; index: string; cols: string[]; partial: boolean };
type Row = { k: string; j: string; h: string };

async function tableNames(db: Client): Promise<string[]> {
  const r = await db.query(`select table_name t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
  return r.rows.map((x) => x.t as string);
}

async function metaOf(db: Client, tables: string[]): Promise<Map<string, Meta>> {
  const out = new Map<string, Meta>();
  const cols = await db.query(
    `select c.relname t, a.attname::text c, format_type(a.atttypid, a.atttypmod) ty, a.attnotnull nn, a.atthasdef hd,
            a.attgenerated <> '' gen, a.attidentity <> '' ident
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped and c.relname = any($1)
      order by c.relname, a.attnum`,
    [tables]
  );
  for (const r of cols.rows) {
    if (!out.has(r.t)) out.set(r.t, { cols: [], pk: [] });
    out.get(r.t)!.cols.push({ name: r.c, type: r.ty, notNull: r.nn, hasDefault: r.hd || r.ident, generated: r.gen });
  }
  const pk = await db.query(
    `select c.relname t, a.attname::text c
       from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
       join unnest(i.indkey::int2[]) with ordinality k(attnum, ord) on true
       join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
      where n.nspname = 'public' and i.indisprimary and c.relname = any($1) order by c.relname, k.ord`,
    [tables]
  );
  for (const r of pk.rows) out.get(r.t)?.pk.push(r.c);
  return out;
}

async function fksOf(db: Client, tables: string[]): Promise<Fk[]> {
  const r = await db.query(
    `select s.relname t, d.relname ref,
            array(select a.attname::text from unnest(c.conkey) with ordinality k(attnum, ord)
                    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum order by k.ord) cols,
            array(select a.attname::text from unnest(c.confkey) with ordinality k(attnum, ord)
                    join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum order by k.ord) refcols
       from pg_constraint c join pg_class s on s.oid = c.conrelid join pg_class d on d.oid = c.confrelid
       join pg_namespace n on n.oid = s.relnamespace
      where c.contype = 'f' and n.nspname = 'public' and s.relname = any($1) order by 1, 2`,
    [tables]
  );
  return r.rows.map((x) => ({ table: x.t, cols: x.cols, ref: x.ref, refCols: x.refcols }));
}

async function uniquesOf(db: Client, tables: string[]): Promise<Unique[]> {
  const r = await db.query(
    `select c.relname t, ic.relname idx, i.indpred is not null partial, i.indexprs is not null expr,
            array(select a.attname::text from unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
                    join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum order by k.ord) cols
       from pg_index i join pg_class c on c.oid = i.indrelid join pg_class ic on ic.oid = i.indexrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and i.indisunique and not i.indisprimary and c.relname = any($1)`,
    [tables]
  );
  return r.rows.filter((x) => !x.expr).map((x) => ({ table: x.t, index: x.idx, cols: x.cols, partial: x.partial }));
}

/** Parents before children; a table that points to itself is ordered row by row later. */
function fkOrder(tables: string[], fks: Fk[]): string[] {
  const set = new Set(tables);
  const deps = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const f of fks) if (set.has(f.table) && set.has(f.ref) && f.ref !== f.table) deps.get(f.table)!.add(f.ref);
  const done: string[] = [];
  const left = new Set(tables);
  while (left.size) {
    const ready = [...left].filter((t) => [...deps.get(t)!].every((d) => !left.has(d))).sort();
    if (!ready.length) throw new Error(`Cycle de clés étrangères entre ${[...left].join(", ")} : ordre de chargement impossible.`);
    for (const t of ready) {
      done.push(t);
      left.delete(t);
    }
  }
  return done;
}

/** Rows of a self-referencing table, parents first. */
function parentsFirst(rows: Row[], pkCol: string, parentCol: string): Row[] {
  const byId = new Map(rows.map((r) => [String(JSON.parse(r.j)[pkCol]), r]));
  const out: Row[] = [];
  const seen = new Set<string>();
  const visit = (id: string, depth: number) => {
    const r = byId.get(id);
    if (!r || seen.has(id) || depth > 1000) return;
    const parent = JSON.parse(r.j)[parentCol];
    if (parent != null) visit(String(parent), depth + 1);
    seen.add(id);
    out.push(r);
  };
  for (const id of byId.keys()) visit(id, 0);
  return out;
}

const checksum = (hashes: string[]) => (hashes.length ? md5([...hashes].sort().join("")) : "—");

function table(headers: string[], rows: (string | number)[][]): string {
  const all = [headers, ...rows.map((r) => r.map(String))];
  const w = headers.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  return all.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ")).join("\n");
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────────────────────────
type Plan = {
  table: string;
  sourceRows: Row[];
  insert: Row[];
  identical: number;
  kept: Set<string>; // source keys whose target row is kept as it is (seeded rows, same meaning)
  conflicts: string[];
  targetBefore: number;
  targetExtra: number;
  cols: string[];
};

async function main() {
  const src = endpoint("SOURCE_URL", process.env.SOURCE_URL, true);
  const dst = endpoint("TARGET_URL", process.env.TARGET_URL || (process.env.TARGET_ENV_FILE ? directUrlOf(process.env.TARGET_ENV_FILE) : undefined), false);
  if (src.label === dst.label) throw new Error("SOURCE_URL et TARGET_URL désignent la même base.");
  console.log(`Source : ${src.label}\nCible  : ${dst.label}\nMode   : ${APPLY ? "ÉCRITURE (--apply)" : "essai à blanc (rien n'est écrit)"}\n`);

  const source = await connect(src);
  const target = await connect(dst);
  const blocking: string[] = [];
  const warnings: string[] = [];
  let finished = false;
  try {
    await source.query("begin transaction isolation level repeatable read read only");
    await source.query(SESSION);
    await target.query(APPLY ? "begin" : "begin transaction isolation level repeatable read read only");
    await target.query(SESSION);
    if (APPLY) await target.query("set local lock_timeout = '5s'");

    // 1. Tables and columns on both sides.
    const sourceTables = await tableNames(source);
    const targetTables = new Set(await tableNames(target));
    const wanted = sourceTables.filter((t) => LOAD_PATTERN.test(t));
    const load = wanted.filter((t) => !skipped(t));
    if (!sourceTables.includes("WarehouseUnit")) throw new Error("La source n'a pas de table WarehouseUnit : ce n'est pas une base d'entrepôt.");
    const stock = (await source.query(`select count(*)::int n, count(*) filter (where "presence" = 'PRESENT')::int here, to_jsonb(max("updatedAt")) #>> '{}' as last from public."WarehouseUnit"`)).rows[0];
    console.log(`Stock de la source : ${stock.n} paires (${stock.here} présentes), dernière modification ${stock.last ?? "—"} UTC.\n`);
    if (wanted.length !== load.length) console.log(`Tables écartées par --skip : ${wanted.filter(skipped).join(", ")}\n`);
    const missing = load.filter((t) => !targetTables.has(t));
    if (missing.length) blocking.push(`${missing.length} table(s) absente(s) de la cible : passer d'abord les migrations (${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", …" : ""}).`);
    const present = load.filter((t) => targetTables.has(t));

    const sMeta = await metaOf(source, [...load, PARTNER]);
    const tMeta = await metaOf(target, [...present, PARTNER]);
    if (!tMeta.has(PARTNER)) throw new Error("La cible n'a pas de table Partner : ce n'est pas la base de l'application.");
    const fks = await fksOf(present.length === load.length ? target : source, load);
    const order = fkOrder(load, fks);

    // Row level security without a policy hides every row from a role that neither owns the table nor bypasses it:
    // the target would look empty.
    const rls = await target.query(
      `select c.relname t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = any($1) and c.relrowsecurity
          and not ((select rolbypassrls or rolsuper from pg_roles where rolname = current_user)
                   or (pg_get_userbyid(c.relowner) = current_user and not c.relforcerowsecurity))`,
      [present]
    );
    if (rls.rows.length) blocking.push(`Le rôle de TARGET_URL ne voit pas les lignes de ${rls.rows.length} table(s) (sécurité par ligne) : ${rls.rows.slice(0, 5).map((r) => r.t).join(", ")}.`);

    const commonCols = new Map<string, string[]>();
    for (const t of [...present, PARTNER]) {
      const s = sMeta.get(t)!;
      const d = tMeta.get(t)!;
      const dBy = new Map(d.cols.map((c) => [c.name, c]));
      const cols: string[] = [];
      for (const c of s.cols.filter((x) => !x.generated)) {
        const other = dBy.get(c.name);
        if (!other) {
          const n = (await source.query(`select count(*)::int n from public.${q(t)} where ${q(c.name)} is not null`)).rows[0].n as number;
          if (n > 0) blocking.push(`${t}.${c.name} : colonne absente de la cible, ${n} valeur(s) seraient perdues.`);
          else warnings.push(`${t}.${c.name} : colonne absente de la cible (vide dans la source, ignorée).`);
        } else if (other.generated) {
          warnings.push(`${t}.${c.name} : colonne calculée dans la cible, non copiée.`);
        } else if (other.type !== c.type) {
          blocking.push(`${t}.${c.name} : type différent (source ${c.type}, cible ${other.type}).`);
        } else cols.push(c.name);
      }
      const sNames = new Set(s.cols.map((c) => c.name));
      for (const c of d.cols.filter((x) => !sNames.has(x.name) && !x.generated)) {
        if (c.notNull && !c.hasDefault) blocking.push(`${t}.${c.name} : colonne obligatoire de la cible, inconnue de la source.`);
        else warnings.push(`${t}.${c.name} : colonne de la cible inconnue de la source (valeur par défaut).`);
      }
      if (s.pk.join() !== d.pk.join() || !s.pk.length) blocking.push(`${t} : clé primaire différente ou absente (source ${s.pk.join("+") || "aucune"}, cible ${d.pk.join("+") || "aucune"}).`);
      if (s.pk.some((c) => !cols.includes(c))) blocking.push(`${t} : colonne de clé primaire non copiable.`);
      commonCols.set(t, cols);
    }

    // The exact tables, frozen for the time of the load, so that what is checked is what is written.
    if (APPLY && present.length) await target.query(`lock table ${present.map((t) => `public.${q(t)}`).join(", ")} in share row exclusive mode`);

    // 2. Partners: matched by key. Seeded rows: matched by natural key. Both give "old id → target id".
    const sPartners = (await source.query(`select "id", "key", "name" from public.${q(PARTNER)} order by "key"`)).rows as { id: string; key: string; name: string }[];
    const tPartners = (await target.query(`select "id", "key" from public.${q(PARTNER)}`)).rows as { id: string; key: string }[];
    const remap = new Map<string, string>();
    const remapWhy = new Map<string, string>();
    const seedPairs: { table: string; natural: string; from: string; to: string }[] = [];
    for (const [t, cfg] of Object.entries(SEEDED)) {
      if (!cfg.naturalKey || !present.includes(t)) continue;
      const pk = sMeta.get(t)!.pk;
      if (pk.length !== 1) continue;
      const sel = `select ${q(pk[0])}::text id, ${q(cfg.naturalKey)}::text nk from public.${q(t)} where ${q(cfg.naturalKey)} is not null`;
      const tBy = new Map((await target.query(sel)).rows.map((r) => [r.nk as string, r.id as string]));
      for (const r of (await source.query(sel)).rows) {
        const to = tBy.get(r.nk);
        if (to && to !== r.id) {
          remap.set(r.id, to);
          remapWhy.set(r.id, `${t} ${cfg.naturalKey}=${r.nk}`);
          seedPairs.push({ table: t, natural: r.nk, from: r.id, to });
        }
      }
    }

    // Where do partner ids (and remapped seed ids) live in the loaded tables? Foreign keys AND plain columns.
    const watched = [...new Set([...sPartners.map((p) => p.id), ...remap.keys()])];
    const exact = new Map<string, Map<string, number>>(); // "table.col" → id → rows
    const inside = new Map<string, Map<string, number>>(); // id found inside a longer text / json value
    if (watched.length) {
      for (const t of load) {
        const parts: string[] = [];
        for (const c of sMeta.get(t)!.cols) {
          const lit = `'${c.name.replace(/'/g, "''")}'`;
          if (TEXT_LIKE.test(c.type)) parts.push(`select ${lit} c, 'eq' kind, w.o, count(*)::int n from public.${q(t)} x join unnest($1::text[]) as w(o) on x.${q(c.name)}::text = w.o group by w.o`);
          if (TEXT_LIKE.test(c.type) || /json|\[\]/.test(c.type))
            parts.push(`select ${lit} c, 'in' kind, w.o, count(*)::int n from public.${q(t)} x join unnest($1::text[]) as w(o) on x.${q(c.name)}::text <> w.o and position(w.o in x.${q(c.name)}::text) > 0 group by w.o`);
        }
        if (!parts.length) continue;
        for (const r of (await source.query(parts.join(" union all "), [watched])).rows) {
          const m = r.kind === "eq" ? exact : inside;
          const key = `${t}.${r.c}`;
          if (!m.has(key)) m.set(key, new Map());
          m.get(key)!.set(r.o, r.n);
        }
      }
    }
    const refs = (id: string) => [...exact.entries()].filter(([, m]) => m.has(id)).map(([col, m]) => ({ col, n: m.get(id)! }));

    const tByKey = new Map(tPartners.map((p) => [p.key, p]));
    const tById = new Map(tPartners.map((p) => [p.id, p]));
    const createPartners: string[] = [];
    console.log("Partenaires (rapprochés par leur clé) :");
    for (const p of sPartners) {
      const used = refs(p.id);
      const usedTxt = used.length ? used.map((u) => `${u.col} ${u.n}`).join(", ") : "aucune ligne ne le cite";
      const forced = PARTNER_MAP.get(p.key);
      const same = forced && forced !== "create" ? tById.get(forced) : forced === "create" ? undefined : tByKey.get(p.key);
      if (forced && forced !== "create" && !same) {
        blocking.push(`--partner-map ${p.key} : l'identifiant donné n'existe pas dans la cible.`);
        continue;
      }
      if (same) {
        if (same.id === p.id) console.log(`  ${p.key} : déjà dans la cible, même identifiant. (${usedTxt})`);
        else {
          remap.set(p.id, same.id);
          remapWhy.set(p.id, `partenaire ${p.key}`);
          console.log(`  ${p.key} : dans la cible sous un autre identifiant → ${p.id} devient ${same.id}${same.key !== p.key ? ` (clé cible ${same.key})` : ""}. (${usedTxt})`);
        }
        continue;
      }
      if (!used.length) {
        console.log(`  ${p.key} : absent de la cible, cité par aucune ligne → non créé.`);
        continue;
      }
      const nearly = tPartners.filter((x) => x.key.toLowerCase() === p.key.toLowerCase());
      if (nearly.length && forced !== "create") {
        blocking.push(`Partenaire ${p.key} : la cible a ${nearly.map((x) => `« ${x.key} » (${x.id})`).join(", ")} mais pas cette clé exacte. Choisir : --partner-map ${p.key}=<identifiant> ou --partner-map ${p.key}=create.`);
        console.log(`  ${p.key} : clé proche dans la cible, à décider. (${usedTxt})`);
        continue;
      }
      if (tById.has(p.id)) {
        blocking.push(`Partenaire ${p.key} : son identifiant est déjà pris dans la cible par « ${tById.get(p.id)!.key} ».`);
        continue;
      }
      createPartners.push(p.id);
      console.log(`  ${p.key} (${p.name}) : absent de la cible → créé avec le même identifiant ${p.id}. (${usedTxt})`);
    }

    if (remap.size) {
      console.log("\nIdentifiants réécrits (ancien → cible) :");
      const seedIds = new Set(seedPairs.map((s) => s.from));
      for (const st of new Set(seedPairs.map((s) => s.table))) {
        const mine = seedPairs.filter((s) => s.table === st);
        const cols = new Map<string, number>();
        for (const s of mine) for (const c of refs(s.from)) cols.set(c.col, (cols.get(c.col) ?? 0) + c.n);
        console.log(`  ${st} : ${mine.length} ligne(s) de départ (${SEEDED[st].naturalKey}) prennent l'identifiant de la cible ; ${[...cols].map(([c, n]) => `${c} ${n}`).join(", ")}`);
      }
      for (const [from, to] of remap) {
        const cols = refs(from);
        if (!seedIds.has(from)) console.log(`  ${remapWhy.get(from)} : ${short(from)} → ${short(to)} ; ${cols.length ? cols.map((c) => `${c.col} ${c.n}`).join(", ") : "aucune colonne concernée"}`);
        for (const [col, m] of inside) {
          if (m.has(from)) warnings.push(`${col} : ${m.get(from)} valeur(s) contiennent l'ancien identifiant (${remapWhy.get(from)}) à l'intérieur d'un texte ou d'un JSON : laissées telles quelles (historique).`);
        }
      }
    }
    const remapCols = (t: string) =>
      new Set([...exact.entries()].filter(([col, m]) => col.startsWith(`${t}.`) && [...m.keys()].some((id) => remap.has(id))).map(([col]) => col.slice(t.length + 1)));
    const olds = [...remap.keys()];
    const news = olds.map((o) => remap.get(o)!);

    // 3. Read the source (ids already rewritten) and compare with the target, table by table.
    const readSource = async (t: string): Promise<Row[]> => {
      const meta = sMeta.get(t)!;
      const cols = commonCols.get(t) ?? meta.cols.filter((c) => !c.generated).map((c) => c.name);
      const rc = remapCols(t);
      const typeOf = new Map(meta.cols.map((c) => [c.name, c.type]));
      const exprs = cols.map((c) =>
        rc.has(c)
          ? `coalesce((select m.n from unnest($1::text[], $2::text[]) as m(o, n) where m.o = t.${q(c)}::text), t.${q(c)}::text)::${typeOf.get(c)} as ${q(c)}`
          : `t.${q(c)}`
      );
      const sql = `select jsonb_build_array(${meta.pk.map((c) => `x.${q(c)}`).join(", ")})::text k, to_jsonb(x)::text j from (select ${exprs.join(", ")} from public.${q(t)} t) x`;
      const r = await source.query(sql, rc.size ? [olds, news] : []);
      return r.rows.map((x) => ({ k: x.k as string, j: x.j as string, h: md5(x.j as string) }));
    };
    const readTarget = async (t: string, withJson: boolean) => {
      const cols = commonCols.get(t)!;
      const pk = tMeta.get(t)!.pk;
      const r = await target.query(
        `select jsonb_build_array(${pk.map((c) => `x.${q(c)}`).join(", ")})::text k, md5(to_jsonb(x)::text) h${withJson ? ", to_jsonb(x)::text j" : ""} from (select ${cols.map(q).join(", ")} from public.${q(t)}) x`
      );
      return new Map(r.rows.map((x) => [x.k as string, { h: x.h as string, j: x.j as string | undefined }]));
    };

    const uniques = present.length ? await uniquesOf(target, present) : [];
    const plans: Plan[] = [];
    const parsedCache = new Map<Row, Record<string, unknown>>();
    const parsed = (r: Row) => {
      let o = parsedCache.get(r);
      if (!o) parsedCache.set(r, (o = JSON.parse(r.j) as Record<string, unknown>));
      return o;
    };

    for (const t of order) {
      const rows = await readSource(t);
      const plan: Plan = { table: t, sourceRows: rows, insert: [], identical: 0, kept: new Set(), conflicts: [], targetBefore: 0, targetExtra: 0, cols: commonCols.get(t) ?? [] };
      plans.push(plan);
      const dup = rows.length - new Set(rows.map((r) => r.k)).size;
      if (dup) blocking.push(`${t} : ${dup} ligne(s) de la source arrivent sur la même clé après réécriture des identifiants.`);
      if (!present.includes(t)) {
        plan.insert = rows;
        continue;
      }
      const seeded = t in SEEDED;
      const existing = await readTarget(t, seeded);
      plan.targetBefore = existing.size;
      const sourceKeys = new Set(rows.map((r) => r.k));
      let changedKept = 0;
      plan.targetExtra = [...existing.keys()].filter((k) => !sourceKeys.has(k)).length;
      for (const r of rows) {
        const e = existing.get(r.k);
        if (!e) plan.insert.push(r);
        else if (e.h === r.h) plan.identical++;
        else if (seeded) {
          const a = parsed(r);
          const b = JSON.parse(e.j!) as Record<string, unknown>;
          const diff = plan.cols.filter((c) => !SEED_VOLATILE.has(c) && JSON.stringify(a[c]) !== JSON.stringify(b[c]));
          plan.kept.add(r.k);
          if (diff.length) {
            const txt = `${t} ${r.k} : ${diff.map((c) => `${c} source ${JSON.stringify(a[c])} / cible ${JSON.stringify(b[c])}`).join(" ; ")}`;
            if (KEEP_TARGET_SEEDS) warnings.push(`Ligne de départ différente, la cible garde la sienne : ${txt}`);
            else blocking.push(`Ligne créée par la migration, modifiée sur le Mac : ${txt}. --keep-target-seeds garde la version de la cible (à corriger ensuite dans l'écran).`);
          }
        } else if (NEW_ONLY && !tMeta.get(t)!.pk.some((c) => /^(bigint|integer|smallint)$/.test(tMeta.get(t)!.cols.find((x) => x.name === c)?.type ?? ""))) {
          plan.kept.add(r.k);
          changedKept++;
        } else plan.conflicts.push(r.k);
      }
      if (changedKept) warnings.push(`${t} : ${changedKept} ligne(s) déjà dans la base partagée avec un autre contenu : la base partagée garde la sienne (--new-only).`);
      if (plan.conflicts.length) blocking.push(`${t} : ${plan.conflicts.length} ligne(s) existent dans la cible avec un autre contenu (ex. ${plan.conflicts.slice(0, 3).join(" ")}). Jamais écrasées.`);
      if (plan.targetExtra && !seeded && !SHARED_ALREADY.has(t) && !ALLOW_NONEMPTY)
        blocking.push(`${t} : la cible contient ${plan.targetExtra} ligne(s) que la source n'a pas. Refus sans --allow-nonempty.`);

      // A new row must not take a unique value another target row already holds.
      if (existing.size && plan.insert.length) {
        for (const u of uniques.filter((x) => x.table === t && !x.partial)) {
          const taken = new Map(
            (await target.query(`select jsonb_build_array(${u.cols.map(q).join(", ")})::text u, jsonb_build_array(${tMeta.get(t)!.pk.map(q).join(", ")})::text k from public.${q(t)} where ${u.cols.map((c) => `${q(c)} is not null`).join(" and ")}`)).rows.map(
              (x) => [JSON.stringify(JSON.parse(x.u)), x.k as string]
            )
          );
          const hits = plan.insert.filter((r) => {
            const vals = u.cols.map((c) => parsed(r)[c]);
            return !vals.some((v) => v == null) && taken.has(JSON.stringify(vals)) && taken.get(JSON.stringify(vals)) !== r.k;
          });
          if (hits.length) blocking.push(`${t} : ${hits.length} ligne(s) à insérer portent une valeur unique déjà prise dans la cible (${u.cols.join("+")}), ex. ${JSON.stringify(u.cols.map((c) => parsed(hits[0])[c]))}.`);
        }
      }
    }

    // Foreign keys leaving the loaded set (Partner, or a table removed by --skip): the parent must exist in the target.
    const loadSet = new Set(load);
    for (const f of fks.filter((x) => !loadSet.has(x.ref) && x.cols.length === 1)) {
      const plan = plans.find((p) => p.table === f.table);
      if (!plan || !targetTables.has(f.ref)) continue;
      const wantedIds = [...new Set(plan.insert.map((r) => parsed(r)[f.cols[0]]).filter((v) => v != null).map(String))];
      if (!wantedIds.length) continue;
      const found = new Set((await target.query(`select ${q(f.refCols[0])}::text v from public.${q(f.ref)} where ${q(f.refCols[0])}::text = any($1)`, [wantedIds])).rows.map((r) => r.v as string));
      const lost = wantedIds.filter((v) => !found.has(v) && !(f.ref === PARTNER && createPartners.includes(v)));
      if (lost.length) blocking.push(`${f.table}.${f.cols[0]} : ${lost.length} valeur(s) sans ligne dans ${f.ref} de la cible (ex. ${short(lost[0])}).`);
    }

    // 4. The plan.
    const toInsert = plans.reduce((n, p) => n + p.insert.length, 0) + createPartners.length;
    console.log("\nPlan par table (ordre de chargement) :");
    console.log(
      table(
        ["table", "source", "à insérer", "identiques", "gardées", "conflits", "cible avant", "cible en plus"],
        [
          [PARTNER, sPartners.length, createPartners.length, "", "", "", tPartners.length, ""],
          ...plans.filter((p) => p.sourceRows.length || p.targetBefore).map((p) => [p.table, p.sourceRows.length, p.insert.length, p.identical, p.kept.size, p.conflicts.length, p.targetBefore, p.targetExtra]),
        ]
      )
    );
    const empty = plans.filter((p) => !p.sourceRows.length && !p.targetBefore).map((p) => p.table);
    if (empty.length) console.log(`Vides des deux côtés (${empty.length}) : ${empty.join(", ")}`);
    console.log(`\nTotal à insérer : ${toInsert} ligne(s).`);
    if (warnings.length) console.log(`\nÀ savoir (${warnings.length}) :\n${warnings.map((w) => `  - ${w}`).join("\n")}`);
    if (blocking.length) console.log(`\nBLOQUANT (${blocking.length}) :\n${blocking.map((b) => `  - ${b}`).join("\n")}`);

    // 5. Write.
    let wrote = false;
    if (APPLY && !blocking.length && toInsert > 0) {
      const insert = async (t: string, cols: string[], rows: string[]) => {
        for (let i = 0; i < rows.length; i += CHUNK) {
          await target.query(
            `insert into public.${q(t)} (${cols.map(q).join(", ")}) overriding system value
             select ${cols.map((c) => `r.${q(c)}`).join(", ")} from unnest($1::text[]) as x(j), lateral jsonb_populate_record(null::public.${q(t)}, x.j::jsonb) r`,
            [rows.slice(i, i + CHUNK)]
          );
        }
      };
      if (createPartners.length) {
        const cols = commonCols.get(PARTNER)!;
        const r = await source.query(`select to_jsonb(x)::text j from (select ${cols.map(q).join(", ")} from public.${q(PARTNER)} where "id" = any($1)) x`, [createPartners]);
        await insert(PARTNER, cols, r.rows.map((x) => x.j as string));
      }
      for (const p of plans) {
        if (!p.insert.length) continue;
        const self = fks.find((f) => f.table === p.table && f.ref === p.table && f.cols.length === 1);
        const rows = self ? parentsFirst(p.insert, self.refCols[0], self.cols[0]) : p.insert;
        await insert(p.table, p.cols, rows.map((r) => r.j));
      }
      wrote = true;
    }

    // 6. Read back and compare: counts and one checksum per table (md5 of the sorted md5 of each row).
    console.log(`\nVérification (${wrote ? "après chargement, avant validation" : "état actuel de la cible"}) :`);
    let different = 0;
    const lines: (string | number)[][] = [];
    for (const p of plans) {
      if (!present.includes(p.table)) continue;
      const now = await readTarget(p.table, false);
      const expected = p.sourceRows.filter((r) => !p.kept.has(r.k));
      const got = expected.map((r) => now.get(r.k)?.h).filter((h): h is string => Boolean(h));
      const absent = expected.length - got.length + [...p.kept].filter((k) => !now.has(k)).length;
      const changed = expected.filter((r) => now.has(r.k) && now.get(r.k)!.h !== r.h).length;
      const a = checksum(expected.map((r) => r.h));
      const b = checksum(got);
      if (absent || changed) different++;
      const status = changed ? `DIFFÉRENT (${changed})` : absent ? (wrote ? `MANQUANT (${absent})` : `à charger (${absent})`) : "identique";
      if (p.sourceRows.length || now.size) lines.push([p.table, p.sourceRows.length, now.size, p.kept.size, a.slice(0, 12), b.slice(0, 12), status]);
    }
    console.log(table(["table", "source", "cible", "gardées", "somme source", "somme cible", "état"], lines));
    console.log("(somme = md5 des md5 de chaque ligne, triés ; « gardées » = lignes de départ de la cible, hors somme)");

    if (wrote) {
      if (different) {
        await target.query("rollback");
        finished = true;
        throw new Error(`${different} table(s) différente(s) après chargement : tout est annulé, rien n'a été écrit.`);
      }
      // Counters (label journal, movement journal) must continue after the highest number loaded. Done last, once the
      // load is proven right: setval is not undone by a rollback.
      for (const p of plans) {
        for (const c of tMeta.get(p.table)!.cols.filter((x) => x.hasDefault && /^(bigint|integer|smallint)$/.test(x.type))) {
          const seq = (await target.query("select pg_get_serial_sequence($1, $2) s", [`public.${q(p.table)}`, c.name])).rows[0].s as string | null;
          if (!seq) continue;
          const r = (await target.query(`select (select max(${q(c.name)}) from public.${q(p.table)})::text mx, last_value::text lv, is_called ic from ${seq}`)).rows[0];
          if (r.mx != null && (BigInt(r.mx) > BigInt(r.lv) || (BigInt(r.mx) === BigInt(r.lv) && !r.ic))) {
            await target.query("select setval($1, $2::bigint, true)", [seq, r.mx]);
            console.log(`Compteur ${p.table}.${c.name} repris à ${r.mx}.`);
          }
        }
      }
      await target.query("commit");
      finished = true;
      console.log(`\nChargé et validé : ${toInsert} ligne(s), toutes relues identiques.`);
    } else {
      await target.query("rollback");
      finished = true;
      if (blocking.length) console.log(`\nRien n'a été écrit : ${blocking.length} point(s) bloquant(s) ci-dessus.`);
      else if (toInsert === 0) console.log(different ? "\nRien à insérer, mais la cible diffère de la source (voir ci-dessus)." : "\nRien à insérer : la cible contient déjà tout, à l'identique.");
      else console.log(`\nEssai à blanc : rien écrit. Relancer avec --apply pour charger ${toInsert} ligne(s).`);
    }

    // 7. Reports that change nothing: catalogue links, and what the source holds outside the warehouse.
    if (!QUICK) {
      await target.query("begin transaction isolation level repeatable read read only");
      await target.query(SESSION);
      try {
        await catalogueReport(source, target, targetTables);
        await otherTablesReport(source, target, sourceTables, targetTables, new Set([...wanted, PARTNER, "_prisma_migrations"]));
      } finally {
        await target.query("rollback");
      }
    }
    if (blocking.length) process.exitCode = 2;
  } finally {
    if (!finished) await target.query("rollback").catch(() => {});
    await source.query("rollback").catch(() => {});
    await source.end();
    await target.end();
  }
}

/**
 * The warehouse never links a pair to the catalogue by an id: WarehouseItem.supplierVariantId / kickdbVariantId are
 * optional hints (the catalogue rows are feed caches that get purged). What links a pair to the offers, the shop
 * stock and the order lines is its barcode (WarehouseItem.gtin + aliases of namespace GTIN). This says how many
 * of the loaded barcodes the target catalogue knows. Index lookups only.
 */
async function catalogueReport(source: Client, target: Client, targetTables: Set<string>) {
  const items = (
    await source.query(
      `select i."id", i."gtin", i."name", i."sizeLabel", i."supplierVariantId" sv, i."kickdbVariantId" kv,
              (select count(*)::int from "WarehouseUnit" u where u."itemId" = i."id") units,
              array(select a."value" from "WarehouseItemAlias" a where a."itemId" = i."id" and a."namespace" = 'GTIN') aliases
         from "WarehouseItem" i`
    )
  ).rows as { id: string; gtin: string | null; name: string; sizeLabel: string | null; sv: string | null; kv: string | null; units: number; aliases: string[] }[];
  const forms = (g: string) => {
    const digits = g.replace(/\D/g, "").replace(/^0+/, "");
    const out = new Set([g]);
    if (digits) for (const len of [12, 13, 14]) if (digits.length <= len) out.add(digits.padStart(len, "0"));
    return [...out];
  };
  const codesOf = (i: (typeof items)[number]) => [...new Set([i.gtin, ...i.aliases].filter((g): g is string => Boolean(g && g.trim())).flatMap(forms))];
  const all = [...new Set(items.flatMap(codesOf))];
  const units = items.reduce((n, i) => n + i.units, 0);
  console.log(`\nLien avec le catalogue (par code-barres, jamais par identifiant) :`);
  console.log(`  Fiches : ${items.length} (${units} paires). Sans code-barres : ${items.filter((i) => !codesOf(i).length).length}. Avec supplierVariantId : ${items.filter((i) => i.sv).length}. Avec kickdbVariantId : ${items.filter((i) => i.kv).length}.`);
  if (!all.length) return;
  const lookup = async (tbl: string, cols: string[]) => {
    if (!targetTables.has(tbl)) return null;
    const found = new Set<string>();
    for (const c of cols) {
      for (let i = 0; i < all.length; i += 2000) {
        for (const r of (await target.query(`select distinct ${q(c)} g from public.${q(tbl)} where ${q(c)} = any($1::text[])`, [all.slice(i, i + 2000)])).rows) found.add(r.g as string);
      }
    }
    return found;
  };
  const known = new Map<string, Set<string> | null>([
    ["SupplierVariant", await lookup("SupplierVariant", ["gtin"])],
    ["KickDBVariant", await lookup("KickDBVariant", ["gtin", "ean"])],
    ["VariantMapping", await lookup("VariantMapping", ["gtin"])],
  ]);
  const hit = (i: (typeof items)[number], set: Set<string> | null | undefined) => Boolean(set && codesOf(i).some((c) => set.has(c)));
  for (const [name, set] of known) {
    if (!set) console.log(`  ${name} : table absente de la cible.`);
    else {
      const linked = items.filter((i) => hit(i, set));
      console.log(`  ${name} : ${linked.length} fiche(s) retrouvée(s) par code-barres (${linked.reduce((n, i) => n + i.units, 0)} paires).`);
    }
  }
  const orphans = items.filter((i) => i.units > 0 && ![...known.values()].some((s) => hit(i, s)));
  console.log(`  Fiches avec des paires mais inconnues du catalogue de la cible : ${orphans.length}${orphans.length ? ` (ex. ${orphans.slice(0, 5).map((i) => `${i.gtin ?? "sans code"} ${i.name}${i.sizeLabel ? ` ${i.sizeLabel}` : ""}`).join(" | ")})` : ""}.`);
  const kv = [...new Set(items.map((i) => i.kv).filter((v): v is string => Boolean(v)))];
  if (kv.length && targetTables.has("KickDBVariant")) {
    const n = (await target.query(`select count(*)::int n from public."KickDBVariant" where "id" = any($1::text[])`, [kv])).rows[0].n as number;
    console.log(`  kickdbVariantId encore présents dans la cible : ${n} sur ${kv.length}.`);
  }
}

/** The source also holds copies of channel tables (orders, purchases, shipments). They are NOT loaded: this only says what the target lacks. */
async function otherTablesReport(source: Client, target: Client, sourceTables: string[], targetTables: Set<string>, ignore: Set<string>) {
  const others = sourceTables.filter((t) => !ignore.has(t));
  const filled: { t: string; n: number }[] = [];
  for (const t of others) {
    const n = (await source.query(`select count(*)::int n from (select 1 from public.${q(t)} limit 1) x`)).rows[0].n as number;
    if (n) filled.push({ t, n: (await source.query(`select count(*)::int n from public.${q(t)}`)).rows[0].n as number });
  }
  if (!filled.length) return console.log("\nAucune autre table remplie dans la source.");
  const sMeta = await metaOf(source, filled.map((f) => f.t));
  const tMeta = await metaOf(target, filled.map((f) => f.t).filter((t) => targetTables.has(t)));
  const lines: (string | number)[][] = [];
  for (const { t, n } of filled) {
    const s = sMeta.get(t)!;
    const d = tMeta.get(t);
    if (!d) {
      lines.push([t, n, "table absente", ""]);
      continue;
    }
    if (s.pk.length !== 1 || d.pk.join() !== s.pk.join()) {
      lines.push([t, n, "?", "?"]);
      continue;
    }
    const pk = s.pk[0];
    const type = d.cols.find((c) => c.name === pk)!.type;
    const stamped = s.cols.some((c) => c.name === "updatedAt") && d.cols.some((c) => c.name === "updatedAt");
    const stamp = stamped ? `to_jsonb("updatedAt") #>> '{}'` : "null";
    const mine = (await source.query(`select ${q(pk)}::text as k, ${stamp} as ts from public.${q(t)}`)).rows as { k: string; ts: string | null }[];
    const theirs = new Map<string, string | null>();
    for (let i = 0; i < mine.length; i += 2000) {
      const r = await target.query(`select ${q(pk)}::text as k, ${stamp} as ts from public.${q(t)} where ${q(pk)} = any($1::${type}[])`, [mine.slice(i, i + 2000).map((m) => m.k)]);
      for (const x of r.rows) theirs.set(x.k as string, x.ts as string | null);
    }
    const absent = mine.filter((m) => !theirs.has(m.k)).length;
    const newer = stamped ? mine.filter((m) => theirs.has(m.k) && m.ts != null && theirs.get(m.k) != null && m.ts > theirs.get(m.k)!).length : "";
    lines.push([t, n, absent, newer]);
  }
  console.log("\nAutres tables remplies dans la source — NON chargées (copies des canaux ; la base partagée fait foi) :");
  console.log(table(["table", "lignes source", "absentes de la cible", "plus récentes dans la source"], lines));
}

main().catch((e) => {
  console.error(`\nERREUR : ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
