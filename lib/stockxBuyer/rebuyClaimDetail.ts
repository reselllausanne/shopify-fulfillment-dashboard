/** Wording a refused re-buy claim puts in the checkout result (pure: shared by the claim, the cron and the supervisor policy). */
export const REBUY_BUSY_DETAIL = "rebuy_in_progress";
export const REBUY_UNAVAILABLE_DETAIL = "rebuy_claim_unavailable";

/** True for the `detail` a refused claim puts in the checkout result. */
export function isRebuyClaimRefusal(detail: string | null | undefined): boolean {
  const d = String(detail ?? "");
  return d.startsWith(REBUY_BUSY_DETAIL) || d.startsWith(REBUY_UNAVAILABLE_DETAIL);
}
