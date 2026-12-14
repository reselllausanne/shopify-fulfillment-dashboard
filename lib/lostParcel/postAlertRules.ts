import { businessDaysSince, LOST_PARCEL_BUSINESS_DAYS } from "./stuck";

/** Pure (safe in the browser): when a parcel we sent needs a person. Days are working days (Vaud). */

export type PostAlertKind = "RETURNED" | "PICKUP" | "NOT_POSTED" | "STUCK";
export type PostStatus = { status: string | null; title: string | null; lastUpdateAt: string | null };
export type PostAlert = { kind: PostAlertKind; text: string; days: number };

export const POST_ALERT_LABEL: Record<PostAlertKind, string> = {
  RETURNED: "Retourné à l'expéditeur",
  STUCK: "Bloqué en route",
  PICKUP: "Client pas passé le retirer",
  NOT_POSTED: "Étiquette faite, jamais reçu par La Poste",
};

/** `status` null: La Poste does not know the number. */
export function postAlertOf(status: PostStatus | null, shippedAt: Date, now: Date): PostAlert | null {
  const state = status?.status?.toUpperCase() ?? "NOT_YET_SENT";
  if (state === "DELIVERED") return null;
  const last = status?.lastUpdateAt ? new Date(status.lastUpdateAt) : null;
  const notPosted = state === "NOT_YET_SENT";
  const since = !notPosted && last && Number.isFinite(last.getTime()) ? last : shippedAt;
  const days = businessDaysSince(since, now);
  if (state === "RETURNED") return { kind: "RETURNED", days, text: status?.title ?? "Retour" };
  if (days < LOST_PARCEL_BUSINESS_DAYS) return null;
  const kind: PostAlertKind = notPosted ? "NOT_POSTED" : state === "WAITING_FOR_PICKUP" ? "PICKUP" : "STUCK";
  return { kind, days, text: status?.title ?? "Inconnu de La Poste" };
}
