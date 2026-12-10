import { Pool } from "pg";

/**
 * A warehouse Mac runs on its own database (warehouse_live). The channel orders and what StockX says about our
 * purchases (parcel number, shipped, delivered, cancelled) are written in the MAIN database, on the VPS: the hourly
 * StockX cron (scripts/stockx-awb-cron.sh: token remint from the saved browser session → auto-link → parcel
 * numbers), the Galaxus EDI imports, the Decathlon sync. Without this, the local order book and SAV read a copy that
 * stops on the day it was taken: no tracking ever "passes".
 *
 * This copies, every few minutes, the rows the main database changed into the local one.
 * - Main database: READ ONLY (the session refuses any write).
 * - Local database: written only when DATABASE_URL is localhost; warehouse and order-book tables are never touched.
 * - A local row edited after the main one (a line closed here, for instance) is kept until the main one changes again.
 *
 *   WAREHOUSE_CHANNEL_MIRROR_URL    main database, read only; unset = off. Never set on the VPS (same database there).
 *   WAREHOUSE_CHANNEL_MIRROR_DAYS   the first pass after a start looks back this many days (default 3)
 *   WAREHOUSE_CHANNEL_MIRROR_MS     interval (default 10 min, never under 2 min)
 */

/** Channel tables the order book, the shipping screen and SAV read. Order matters only for the log. */
export const MIRROR_TABLES = [
  "GalaxusOrder",
  "GalaxusOrderLine",
  "GalaxusStockxMatch",
  "GalaxusExternalBuy",
  "StxPurchaseUnit",
  "OrderMatch",
  "Shipment",
  "ShipmentItem",
  "DecathlonOrder",
  "DecathlonOrderLine",
  "DecathlonStockxMatch",
] as const;

const LOCAL_DB = /@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//;
const PAGE = 2000;
const BATCH = 200;
/** Rows committed late keep an older updatedAt than rows already seen: re-read this much behind the mark. */
const OVERLAP_MS = 15 * 60_000;

export function isLocalDatabaseUrl(url: string | undefined | null): boolean {
  return LOCAL_DB.test(String(url ?? ""));
}

/**
 * A read-only session must never go through a TRANSACTION pooler (Supabase port 6543, `pgbouncer=true`): the pooler
 * hands the server connection, still read-only, to the production app next, whose writes then fail with
 * "cannot execute UPDATE in a read-only transaction" (seen 2026-12-10 on every worker). Session mode (port 5432,
 * DIRECT_URL) keeps the session ours. Returns a reason when the URL is refused.
 */
export function transactionPoolerReason(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.searchParams.get("pgbouncer") === "true") return "pgbouncer=true (transaction pooler)";
    if (u.port === "6543") return "port 6543 (transaction pooler)";
    return null;
  } catch {
    return "not a URL";
  }
}

export type MirrorTableReport = { read: number; written: number; skipped: number; note?: string };
export type MirrorReport = { ms: number; tables: Record<string, MirrorTableReport> };

const pools = new Map<string, Pool>();
function poolFor(url: string, readOnly: boolean): Pool {
  const key = `${readOnly ? "ro" : "rw"}:${url}`;
  let p = pools.get(key);
  if (!p) {
    p = new Pool({
      connectionString: url.replace(/\?.*$/, ""),
      ssl: isLocalDatabaseUrl(url) ? undefined : { rejectUnauthorized: false },
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      // No session-level GUC here: a pooler may hand this backend to the production app afterwards. Read-only is
      // enforced per transaction instead (readOnlyQuery).
      options: readOnly ? "-c statement_timeout=20000" : undefined,
    });
    pools.set(key, p);
  }
  return p;
}

export async function closeMirrorPools(): Promise<void> {
  await Promise.all([...pools.values()].map((p) => p.end().catch(() => undefined)));
  pools.clear();
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * One statement inside a READ ONLY transaction: the server refuses any write, and nothing of it outlives the COMMIT,
 * so a pooled backend handed to another client afterwards is untouched (a session-level
 * `default_transaction_read_only=on` through the Supabase transaction pooler broke production writes on 2026-12-10).
 */
export async function readOnlyQuery<R extends Record<string, unknown> = Record<string, unknown>>(
  pool: Pool,
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: R[]; rowCount: number | null }> {
  const c = await pool.connect();
  try {
    await c.query("begin read only");
    const r = await c.query(sql, params);
    await c.query("commit");
    return { rows: r.rows as R[], rowCount: r.rowCount };
  } catch (err) {
    await c.query("rollback").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

async function columnsOf(pool: Pool, table: string): Promise<string[]> {
  const r = await readOnlyQuery<{ c: string }>(
    pool,
    "select column_name c from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position",
    [table],
  );
  return r.rows.map((x) => x.c);
}

async function primaryKeyOf(pool: Pool, table: string): Promise<string[]> {
  const r = await pool.query<{ c: string }>(
    `select a.attname c from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = $1::regclass and i.indisprimary`,
    [`public.${q(table)}`],
  );
  return r.rows.map((x) => x.c);
}

/**
 * One pass: for each table, the main database's rows with updatedAt after `marks[table]` (or `since`), upserted into
 * the local one. Moves `marks` forward (minus an overlap). Pure SQL, both ends Postgres.
 */
export async function mirrorChannelsOnce(opts: {
  sourceUrl: string;
  targetUrl: string;
  since: Date;
  marks?: Map<string, Date>;
  tables?: readonly string[];
}): Promise<MirrorReport> {
  if (!isLocalDatabaseUrl(opts.targetUrl)) throw new Error("channel mirror: the target database is not local");
  if (opts.sourceUrl.replace(/\?.*$/, "") === opts.targetUrl.replace(/\?.*$/, "")) {
    throw new Error("channel mirror: source and target are the same database");
  }
  const pooler = transactionPoolerReason(opts.sourceUrl);
  if (pooler) throw new Error(`channel mirror: refuse to read through a transaction pooler (${pooler}); use the direct/session URL`);
  const started = Date.now();
  const src = poolFor(opts.sourceUrl, true);
  const dst = poolFor(opts.targetUrl, false);
  const marks = opts.marks ?? new Map<string, Date>();
  const report: MirrorReport = { ms: 0, tables: {} };

  for (const table of opts.tables ?? MIRROR_TABLES) {
    const rep: MirrorTableReport = { read: 0, written: 0, skipped: 0 };
    report.tables[table] = rep;
    try {
      const targetCols = await columnsOf(dst, table);
      if (!targetCols.length) {
        rep.note = "absent locally";
        continue;
      }
      const sourceCols = new Set(await columnsOf(src, table));
      if (!sourceCols.size) {
        rep.note = "absent in main";
        continue;
      }
      const shared = targetCols.filter((c) => sourceCols.has(c));
      const pk = await primaryKeyOf(dst, table);
      if (!shared.includes("updatedAt") || !pk.length || !pk.every((c) => shared.includes(c))) {
        rep.note = "no updatedAt or primary key";
        continue;
      }
      const list = shared.map(q).join(", ");
      const set = shared.filter((c) => !pk.includes(c)).map((c) => `${q(c)} = excluded.${q(c)}`).join(", ");
      const upsert = `insert into public.${q(table)} (${list})
        select ${list} from jsonb_populate_recordset(null::public.${q(table)}, $1::jsonb)
        on conflict (${pk.map(q).join(", ")}) do update set ${set}
        where public.${q(table)}."updatedAt" is null or public.${q(table)}."updatedAt" < excluded."updatedAt"`;

      let from = marks.get(table) ?? opts.since;
      let maxSeen = from;
      for (;;) {
        const page = await readOnlyQuery<{ j: string; u: Date }>(
          src,
          `select to_jsonb(x)::text j, x."updatedAt" u from (select ${list} from public.${q(table)}
             where "updatedAt" >= $1 order by "updatedAt" limit ${PAGE}) x`,
          [from],
        );
        rep.read += page.rows.length;
        for (let i = 0; i < page.rows.length; i += BATCH) {
          const rows = page.rows.slice(i, i + BATCH).map((r) => r.j);
          const done = await writeBatch(dst, upsert, rows);
          rep.written += done.written;
          rep.skipped += done.skipped;
          if (done.error && !rep.note) rep.note = done.error;
        }
        const last = page.rows.at(-1)?.u;
        if (last && last > maxSeen) maxSeen = last;
        if (page.rows.length < PAGE || !last || last.getTime() === from.getTime()) break;
        from = last;
      }
      marks.set(table, new Date(Math.max(maxSeen.getTime() - OVERLAP_MS, (marks.get(table) ?? opts.since).getTime())));
    } catch (err) {
      rep.note = err instanceof Error ? err.message.slice(0, 200) : String(err);
    }
  }
  report.ms = Date.now() - started;
  return report;
}

/** A batch in one transaction; on failure, row by row so one bad row does not hold the others back. */
async function writeBatch(dst: Pool, sql: string, rows: string[]): Promise<{ written: number; skipped: number; error?: string }> {
  const one = async (payload: string[]) => {
    const c = await dst.connect();
    try {
      await c.query("begin");
      // Rows arrive in any order (a match before its order): foreign keys and triggers wait (replica role).
      await c.query("set local session_replication_role = replica");
      const r = await c.query(sql, [`[${payload.join(",")}]`]);
      await c.query("commit");
      return r.rowCount ?? 0;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };
  try {
    return { written: await one(rows), skipped: 0 };
  } catch {
    let written = 0;
    let skipped = 0;
    let error: string | undefined;
    for (const row of rows) {
      try {
        written += await one([row]);
      } catch (err) {
        skipped++;
        error ??= err instanceof Error ? err.message.slice(0, 200) : String(err);
      }
    }
    return { written, skipped, error };
  }
}

const STARTED = Symbol.for("resell.localChannelMirror.started");

/** Starts the loop in the app process of a warehouse Mac. Does nothing unless WAREHOUSE_CHANNEL_MIRROR_URL is set. */
export function startLocalChannelMirror(): void {
  const sourceUrl = process.env.WAREHOUSE_CHANNEL_MIRROR_URL?.trim();
  const targetUrl = process.env.DATABASE_URL ?? "";
  if (!sourceUrl || sourceUrl === "none") return;
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[STARTED]) return;
  if (!isLocalDatabaseUrl(targetUrl)) {
    console.warn("[channel-mirror] off: DATABASE_URL is not a local database");
    return;
  }
  g[STARTED] = true;
  const days = Math.max(Number(process.env.WAREHOUSE_CHANNEL_MIRROR_DAYS ?? 3) || 3, 0.01);
  const intervalMs = Math.max(Number(process.env.WAREHOUSE_CHANNEL_MIRROR_MS ?? 10 * 60_000) || 0, 2 * 60_000);
  const since = new Date(Date.now() - days * 86_400_000);
  const marks = new Map<string, Date>();
  const tick = async () => {
    try {
      const r = await mirrorChannelsOnce({ sourceUrl, targetUrl, since, marks });
      const summary = Object.entries(r.tables)
        .filter(([, t]) => t.read || t.note)
        .map(([name, t]) => `${name} ${t.written}/${t.read}${t.skipped ? ` (${t.skipped} refused)` : ""}${t.note ? ` [${t.note}]` : ""}`);
      console.info("[channel-mirror] pass", { ms: r.ms, tables: summary.join(" | ") || "nothing new" });
    } catch (err) {
      console.error("[channel-mirror] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), intervalMs).unref?.();
    }
  };
  console.info("[channel-mirror] start", { intervalMs, lookbackDays: days });
  setTimeout(() => void tick(), 15_000).unref?.();
}
