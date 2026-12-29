/**
 * Retry helper for idempotent DB writes inside long-running ads jobs.
 *
 * `inventory:sync` upserts ~2M offers in 300-row statements and can run for hours.
 * A single dropped connection ("Server has closed the connection", Prisma P1017)
 * used to abort the whole run (2026-10-19 and 2026-10-20: failed after 6-15 h, run
 * never finalized). Every statement wrapped here is an idempotent upsert/update, so
 * re-running a chunk after a reconnect is safe.
 */

const TRANSIENT_PRISMA_CODES = new Set([
  "P1001", // can't reach database server
  "P1002", // database server timed out
  "P1008", // operations timed out
  "P1017", // server has closed the connection
  "P2024", // timed out fetching a connection from the pool
]);

const TRANSIENT_MESSAGE =
  /server has closed the connection|terminating connection|connection terminated|connection reset|econnreset|epipe|can't reach database server/i;

export function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_PRISMA_CODES.has(code)) return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && TRANSIENT_MESSAGE.test(message);
}

export type RetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; message: string }) => void;
};

export async function withTransientDbRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const attempts = options.attempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !isTransientDbError(err)) throw err;
      const delayMs = Math.min(baseDelayMs * 2 ** (attempt - 1), 60_000);
      options.onRetry?.({
        attempt,
        delayMs,
        message: err instanceof Error ? err.message.slice(0, 200) : String(err),
      });
      await sleep(delayMs);
    }
  }
}
