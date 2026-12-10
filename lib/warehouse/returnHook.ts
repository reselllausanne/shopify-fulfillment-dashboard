/**
 * A pair scanned back in the warehouse must open a task for customer service (who decides the refund).
 * The warehouse module stays isolated from the rest of the app, so the opener is plugged in from outside
 * (app/api/warehouse/[...path]/route.ts), like the order and shipping sources. Without an opener nothing
 * happens: the return itself is never blocked by customer service.
 */
export type ReturnTaskInput = {
  channel: string | null;
  orderRef: string | null;
  lineId: string | null;
  details: Record<string, unknown>;
  by: string;
};
/** What became of the customer's return file (e.g. the Shopify return marked checked, which unlocks the SAV refund). */
export type ReturnFileOutcome = { status: string; message: string | null };
export type ReturnTaskOpener = (input: ReturnTaskInput) => Promise<{ id: string; title: string; returnFile?: ReturnFileOutcome | null }>;

let opener: ReturnTaskOpener | null = null;

export function setReturnTaskOpener(fn: ReturnTaskOpener | null): void {
  opener = fn;
}

/** Opens the task; a failure comes back as a message for the screen, it never undoes the return and is not thrown. */
export async function openReturnTask(
  input: ReturnTaskInput
): Promise<{ task: { id: string; title: string } | null; returnFile: ReturnFileOutcome | null; error: string | null }> {
  if (!opener) return { task: null, returnFile: null, error: null };
  try {
    const { returnFile, ...task } = await opener(input);
    return { task, returnFile: returnFile ?? null, error: null };
  } catch (err) {
    return { task: null, returnFile: null, error: err instanceof Error ? err.message : String(err) };
  }
}
