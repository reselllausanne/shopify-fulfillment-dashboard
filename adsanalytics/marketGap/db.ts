/**
 * Production DB access for the market-gap labeler.
 *
 * - DIRECT_URL only (Supabase session pooler, port 5432). DATABASE_URL is the transaction
 *   pooler: a read-only session through it poisoned pooled backends on 2026-12-10.
 * - Every read is `BEGIN READ ONLY; SET LOCAL statement_timeout; ...; COMMIT`: nothing
 *   outlives the transaction, so no session state can leak to another client.
 * - `timestamp without time zone` columns are naive UTC; they are parsed as UTC here, so
 *   results do not depend on the machine's TZ.
 */
import { Pool, types as pgTypes, type PoolClient } from "pg";

import { transactionPoolerReason } from "@/lib/localChannelMirror";

const TIMESTAMP_OID = 1114;

const utcTypes = {
  getTypeParser(oid: number, format?: string) {
    if (oid === TIMESTAMP_OID && format !== "binary") {
      return (value: string) => new Date(`${value.replace(" ", "T")}Z`);
    }
    return pgTypes.getTypeParser(oid, format as "text");
  },
};

export function resolveDirectUrl(env: Record<string, string | undefined> = process.env): string {
  const url = (env.DIRECT_URL ?? "").trim();
  if (!url) {
    throw new Error("DIRECT_URL is required (session pooler, port 5432); DATABASE_URL is never used by market-gap");
  }
  const pooler = transactionPoolerReason(url);
  if (pooler) throw new Error(`market-gap refuses the transaction pooler (${pooler}); DIRECT_URL must be the session URL`);
  return url;
}

function isLocal(url: string): boolean {
  return /@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(url);
}

export class MarketGapDb {
  private readonly pool: Pool;
  readonly statementTimeoutMs: number;
  queries = 0;
  totalMs = 0;
  slowest = { ms: 0, label: "" };

  constructor(url: string, statementTimeoutMs: number) {
    this.statementTimeoutMs = statementTimeoutMs;
    this.pool = new Pool({
      connectionString: url.replace(/\?.*$/, ""),
      ssl: isLocal(url) ? undefined : { rejectUnauthorized: false },
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      types: utcTypes,
    });
  }

  private async inTx<R>(readOnly: boolean, timeoutMs: number, fn: (c: PoolClient) => Promise<R>): Promise<R> {
    const c = await this.pool.connect();
    try {
      await c.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
      await c.query(`SET LOCAL statement_timeout = ${Math.max(1000, Math.floor(timeoutMs))}`);
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  /** One read-only statement. */
  async read<R extends Record<string, unknown>>(
    label: string,
    sql: string,
    params: unknown[] = [],
    timeoutMs = this.statementTimeoutMs
  ): Promise<R[]> {
    const t0 = Date.now();
    const rows = await this.inTx(true, timeoutMs, async (c) => (await c.query(sql, params)).rows as R[]);
    this.track(label, Date.now() - t0);
    return rows;
  }

  /** Writes are only used by market-gap:apply (the ledger). */
  async write(label: string, sql: string, params: unknown[] = []): Promise<number> {
    const t0 = Date.now();
    const n = await this.inTx(false, this.statementTimeoutMs, async (c) => (await c.query(sql, params)).rowCount ?? 0);
    this.track(label, Date.now() - t0);
    return n;
  }

  private track(label: string, ms: number): void {
    this.queries += 1;
    this.totalMs += ms;
    if (ms > this.slowest.ms) this.slowest = { ms, label };
  }

  async end(): Promise<void> {
    await this.pool.end().catch(() => undefined);
  }
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
