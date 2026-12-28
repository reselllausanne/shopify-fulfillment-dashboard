export type SendOptions = {
  perSecond: number;
  concurrency: number;
  onSent?: (id: string) => void;
  onProgress?: (sent: number, failed: number) => void;
};

export type SendResult = { sent: number; failed: number; errors: string[] };

/** Runs `send` on every item in parallel, never faster than `perSecond` (Google allows 1,000 per second). */
export async function sendAll<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  send: (item: T) => Promise<unknown>,
  options: SendOptions
): Promise<SendResult> {
  const startedAt = Date.now();
  const errors: string[] = [];
  let next = 0;
  let sent = 0;
  let failed = 0;
  // A wrong setting refuses everything: stop early instead of sending 800,000 refusals.
  const tooManyFailures = () => failed >= 200 && failed > sent * 0.05;

  const worker = async () => {
    while (next < items.length && !tooManyFailures()) {
      const index = next;
      next += 1;
      const wait = startedAt + (index / options.perSecond) * 1000 - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const id = idOf(items[index]);
      try {
        await send(items[index]);
        sent += 1;
        options.onSent?.(id);
      } catch (err) {
        failed += 1;
        if (errors.length < 10) errors.push(`${id}: ${String(err instanceof Error ? err.message : err).slice(0, 300)}`);
      }
      if ((sent + failed) % 10_000 === 0) options.onProgress?.(sent, failed);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, items.length) }, worker));
  if (tooManyFailures()) errors.unshift(`stopped after ${failed} refusals`);
  return { sent, failed, errors };
}
