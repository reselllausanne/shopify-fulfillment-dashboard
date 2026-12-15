import { businessDaysSince, LOST_PARCEL_BUSINESS_DAYS } from "./stuck";

/** Pure (safe in the browser): when a parcel we sent needs a person. Days are working days (Vaud). */

export type PostAlertKind = "RETURNED" | "PICKUP" | "NOT_POSTED" | "STUCK";
export type PostStatus = { status: string | null; title: string | null; lastUpdateAt: string | null; /** Delivered once, then on the move again: the customer sent it back. */ sentBack?: boolean };

/** Several mailpieces under one number: the latest news counts; one delivered before it means the parcel comes back. */
export function latestPostStatus(list: PostStatus[]): PostStatus {
  const sorted = [...list].sort((a, b) => String(b.lastUpdateAt ?? "").localeCompare(String(a.lastUpdateAt ?? "")));
  const latest = sorted[0];
  const up = (s: PostStatus) => s.status?.toUpperCase() ?? "";
  const sentBack = up(latest) !== "DELIVERED" && sorted.slice(1).some((s) => up(s) === "DELIVERED");
  return sentBack ? { ...latest, sentBack } : latest;
}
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
  if (status?.sentBack) return { kind: "RETURNED", days, text: `Livré, puis renvoyé par le client : retour en route (${status.title ?? "en déplacement"})` };
  if (days < LOST_PARCEL_BUSINESS_DAYS) return null;
  const kind: PostAlertKind = notPosted ? "NOT_POSTED" : state === "WAITING_FOR_PICKUP" ? "PICKUP" : "STUCK";
  return { kind, days, text: status?.title ?? "Inconnu de La Poste" };
}
