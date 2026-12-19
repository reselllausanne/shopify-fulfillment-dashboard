/**
 * A pair scanned back in the warehouse must open a task for customer service (who decides the refund).
 * The warehouse module stays isolated from the rest of the app, so the opener is plugged in from outside
 * (app/api/warehouse/[...path]/route.ts), like the order and shipping sources. Without an opener nothing
 * happens: the return itself is never blocked by customer service.
 */
export type ReturnTaskInput = {
  channel: string | null;
  orderRef: string | null;
  /** The order as customer service names it, when the caller knows it (the return file's order name). */
  orderName?: string | null;
  lineId: string | null;
  /** The customer's return file the parcel belongs to, when the desk worked from one. */
  marketplaceReturnId?: string | null;
  details: Record<string, unknown>;
  by: string;
};
export type ReturnTaskOpener = (input: ReturnTaskInput) => Promise<{ id: string; title: string }>;

let opener: ReturnTaskOpener | null = null;

export function setReturnTaskOpener(fn: ReturnTaskOpener | null): void {
  opener = fn;
}

/** Opens the task; a failure comes back as a message for the screen, it never undoes the return and is not thrown. */
export async function openReturnTask(input: ReturnTaskInput): Promise<{ task: { id: string; title: string } | null; error: string | null }> {
  if (!opener) return { task: null, error: null };
  try {
    return { task: await opener(input), error: null };
  } catch (err) {
    return { task: null, error: err instanceof Error ? err.message : String(err) };
  }
}
