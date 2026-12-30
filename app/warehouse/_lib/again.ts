/** The app restarts for a few seconds at each release: the proxy answers 502, 503 or 504 meanwhile. */
const RESTARTING = new Set([502, 503, 504]);
const WAITS_MS = [1_000, 2_000, 4_000, 8_000, 10_000];

/**
 * Asked again until the app is back (25 s at most), then the last answer or error as it came. Only for a request that may
 * be sent twice: a document to read, a state to write. Never for one that makes a shipment.
 */
export async function askAgain(ask: () => Promise<Response>, waits: readonly number[] = WAITS_MS): Promise<Response> {
  for (const ms of waits) {
    const res = await ask().catch(() => null);
    if (res && !RESTARTING.has(res.status)) return res;
    await new Promise((r) => setTimeout(r, ms));
  }
  return ask();
}
