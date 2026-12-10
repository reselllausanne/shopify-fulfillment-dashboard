import type { WarehouseDb } from "./db";

/**
 * A pair received at the warehouse may be one the rest of the app is waiting for (a supplier order line closes by
 * itself, lib/supplierOrders/autoReceive.ts). The warehouse module stays isolated from the rest of the app, so the
 * listener is plugged in from outside (app/api/warehouse/[...path]/route.ts), like the customer-service task opener
 * (returnHook.ts). Without a listener nothing happens (tests, scripts).
 *
 * The reception never pays for it: the listener is told once the pair is committed, its failure is never a throw, and
 * the scan waits for it WAIT_MS at most (past that it finishes on its own). The listener logs its own failures (the
 * supplier orders write one line): this module logs from api/http.ts only.
 */
export type ReceivedUnitFacts = {
  unitId: string;
  /** The reception batch the pair was scanned into. */
  batchId: string;
  gtin: string | null;
  size: string | null;
  /** Who scanned it (the actor's role). */
  actor: string | null;
};
export type ReceivedUnitListener = (db: WarehouseDb, facts: ReceivedUnitFacts) => Promise<unknown>;

let listener: ReceivedUnitListener | null = null;

export function setReceivedUnitListener(fn: ReceivedUnitListener | null): void {
  listener = fn;
}

/** Backstop only: a listener caps its own time (the supplier orders wait 2 s). */
const WAIT_MS = 2_500;

/**
 * Tells the listener about a pair just received. Never throws (a listener that throws anyway, even before its first
 * await, is ignored: it logs its own failures); returns after WAIT_MS at the latest.
 */
export async function notifyUnitReceived(db: WarehouseDb, facts: ReceivedUnitFacts, waitMs = WAIT_MS): Promise<void> {
  const fn = listener;
  if (!fn) return;
  const work = Promise.resolve()
    .then(() => fn(db, facts))
    .then(
      () => undefined,
      () => undefined // its own failure, already logged by the listener
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
