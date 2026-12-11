import type { WarehouseDb } from "./db";

/**
 * A pair received at the warehouse may be one the rest of the app is waiting for (a supplier order line closes by
 * itself, lib/supplierOrders/autoReceive.ts); a scan cancelled before the batch closes (voidReceivedScan, a box scanned
 * twice) must then stop counting there. The warehouse module stays isolated from the rest of the app, so the
 * listeners are plugged in from outside (app/api/warehouse/[...path]/route.ts), like the customer-service task opener
 * (returnHook.ts). Without a listener nothing happens (tests, scripts).
 *
 * The warehouse gesture never pays for it: a listener is told once the gesture is committed, its failure is never a
 * throw, and the gesture waits for it WAIT_MS at most (past that it finishes on its own). The listeners log their own
 * failures (the supplier orders write one line): this module logs from api/http.ts only.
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

export type VoidedUnitFacts = {
  /** The pair whose scan was cancelled. */
  unitId: string;
  /** Who cancelled it (the actor's role). */
  actor: string | null;
};
export type VoidedUnitListener = (db: WarehouseDb, facts: VoidedUnitFacts) => Promise<unknown>;

let listener: ReceivedUnitListener | null = null;
let voidListener: VoidedUnitListener | null = null;

export function setReceivedUnitListener(fn: ReceivedUnitListener | null): void {
  listener = fn;
}

export function setVoidedUnitListener(fn: VoidedUnitListener | null): void {
  voidListener = fn;
}

/** Backstop only: a listener caps its own time (the supplier orders wait 2 s). */
const WAIT_MS = 2_500;

/** Never throws (a listener that throws anyway, even before its first await, is ignored); WAIT_MS at the latest. */
async function tell<F>(fn: ((db: WarehouseDb, facts: F) => Promise<unknown>) | null, db: WarehouseDb, facts: F, waitMs: number): Promise<void> {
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

/** Tells the listener about a pair just received. Never throws; returns after WAIT_MS at the latest. */
export async function notifyUnitReceived(db: WarehouseDb, facts: ReceivedUnitFacts, waitMs = WAIT_MS): Promise<void> {
  await tell(listener, db, facts, waitMs);
}

/**
 * Tells the listener a pair's scan was cancelled. Never throws; returns after WAIT_MS at the latest. Told on a replay
 * too: the listener undoes by pair, a second time changes nothing.
 */
export async function notifyUnitVoided(db: WarehouseDb, facts: VoidedUnitFacts, waitMs = WAIT_MS): Promise<void> {
  await tell(voidListener, db, facts, waitMs);
}
