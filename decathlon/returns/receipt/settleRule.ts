import { MARKETPLACE_RETURN_PLATFORM_DECATHLON, isReturnAutomationDryRun } from "./config";

export type SettleRow = { platform: string; localStatus: string; externalReturnId?: string | null; rawJson: unknown };

/**
 * A Decathlon return the desk checked « ok » is finished by itself: received, refunded, closed at Decathlon. The
 * person who opened the box is the only decision; a pair not ok (worn, damaged, wrong article) is never refunded by
 * this path, customer service decides (and putting it back to stock from the return console counts as « ok »).
 */
export function canSettleDecathlonReturn(row: SettleRow): boolean {
  const raw = (row.rawJson as any) || {};
  return (
    row.platform === MARKETPLACE_RETURN_PLATFORM_DECATHLON &&
    ["inspected", "processing"].includes(row.localStatus) &&
    // A parcel of ours that came back undelivered has no Decathlon return behind it.
    raw.kind !== "UNDELIVERABLE" &&
    !String(row.externalReturnId ?? "").startsWith("undeliverable:") &&
    raw.opsInspection?.restocked === true
  );
}

/** A rehearsal (RETURN_AUTOMATION_DRY_RUN) must never mark a real return as refunded: nothing settles by itself. */
export const settlesByItself = (row: SettleRow): boolean => canSettleDecathlonReturn(row) && !isReturnAutomationDryRun();
