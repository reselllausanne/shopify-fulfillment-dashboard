import type { PrismaClient } from "@prisma/client";
import { DAY, ddmm, hhmm } from "@/lib/alerts/time";
import { FAILURE_WORD, type CarrierFailure } from "./carrier";
import type { ScanSummary } from "./scan";

/**
 * Each pass of the parcel watch leaves one line in the job log (GalaxusJobRun, jobName "sav-lost-parcel"): the
 * SAV screen reads the last one to say when the parcels were last checked and how many the carrier answered for.
 */

export const LOST_PARCEL_JOB = "sav-lost-parcel";

export type LostParcelRun = { at: string; success: boolean; summary: ScanSummary | null; error: string | null };

type RunDb = Pick<PrismaClient, "galaxusJobRun">;

/**
 * A pass failed when parcels were due and the carrier answered for none of them. A pass that waited, as Swiss
 * Post asked after a 429, did what it had to.
 */
export function runSucceeded(s: Pick<ScanSummary, "due" | "checked"> & Partial<Pick<ScanSummary, "pausedUntil">>): boolean {
  if (s.pausedUntil) return true;
  return !(s.due > 0 && s.checked === 0);
}

export async function recordLostParcelRun(db: RunDb, summary: ScanSummary, startedAt: Date, finishedAt: Date): Promise<void> {
  await db.galaxusJobRun.create({
    data: {
      jobName: LOST_PARCEL_JOB,
      startedAt,
      finishedAt,
      success: runSucceeded(summary),
      errorMessage: summary.firstError ? summary.firstError.slice(0, 500) : null,
      resultJson: summary as unknown as object,
    },
  });
}

export async function lastLostParcelRun(db: RunDb): Promise<LostParcelRun | null> {
  const row = await db.galaxusJobRun.findFirst({
    where: { jobName: LOST_PARCEL_JOB },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true, success: true, errorMessage: true, resultJson: true },
  });
  if (!row) return null;
  const summary = row.resultJson && typeof row.resultJson === "object" && !Array.isArray(row.resultJson) ? (row.resultJson as unknown as ScanSummary) : null;
  return { at: row.startedAt.toISOString(), success: row.success, summary, error: row.errorMessage };
}

export type WatchWord = { tone: "green" | "amber" | "red" | "slate"; text: string; /** Business days without a scan before an alert. */ threshold: number };

const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

/** The failure most parcels met, in words. */
function mainFailure(failures: Partial<Record<CarrierFailure, number>> | undefined): string {
  const top = Object.entries(failures ?? {}).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0];
  return top ? FAILURE_WORD[top[0] as CarrierFailure] ?? top[0] : FAILURE_WORD.ERROR;
}

/** Pure: one sentence for the SAV screen about the last pass of the parcel watch. */
export function describeLostParcelWatch(run: LostParcelRun | null, now: Date, fallbackThreshold: number): WatchWord {
  return { ...watchWords(run, now), threshold: run?.summary?.threshold ?? fallbackThreshold };
}

/** "10.12 à 09:30" in Zurich, from an ISO time (null when unreadable). */
function dayAt(isoTime: string | null | undefined): string | null {
  const t = isoTime ? new Date(isoTime) : null;
  return t && Number.isFinite(t.getTime()) ? `${ddmm(t)} à ${hhmm(t)}` : null;
}

function watchWords(run: LostParcelRun | null, now: Date): Omit<WatchWord, "threshold"> {
  if (!run) return { tone: "slate", text: "Aucun contrôle des colis enregistré : surveillance éteinte, à allumer après l'essai à blanc sur le serveur." };
  const at = new Date(run.at);
  const when = `Dernier contrôle le ${ddmm(at)} à ${hhmm(at)}`;
  const stale = now.getTime() - at.getTime() > 3 * DAY ? " Aucun contrôle depuis plus de 3 jours : vérifier le worker." : "";
  const s = run.summary;
  if (!s) return { tone: run.success ? "green" : "red", text: `${when}.${run.error ? ` ${run.error}` : ""}${stale}` };
  // Swiss Post asked to slow down (429): the watch waits as long as it was told.
  const pausedTill = dayAt(s.pausedUntil);
  if (pausedTill && !s.rateLimited) {
    return { tone: "amber", text: `${when} : en pause, La Poste a demandé d'attendre (trop de requêtes) jusqu'au ${pausedTill}. Aucun colis demandé, reprise au passage suivant.${stale}` };
  }
  const limitedTill = dayAt(s.rateLimited?.until);
  if (limitedTill) {
    const read = s.checked > 0 ? `${s.checked} colis suivi${s.checked > 1 ? "s" : ""}${s.stuck ? `, ${plural(s.stuck, "bloqué", "bloqués")}` : ", aucun bloqué"} ; ` : "";
    const left = s.notAsked ?? 0;
    return {
      tone: "amber",
      text: `${when} : ${read}arrêté sur demande de La Poste (trop de requêtes)${left ? `, ${plural(left, "colis pas demandé", "colis pas demandés")}` : ""}. Pas de nouvelle demande avant le ${limitedTill}.${stale}`,
    };
  }
  if (s.due === 0) return { tone: stale ? "amber" : "green", text: `${when} : ${s.watched} colis parti${s.watched > 1 ? "s" : ""} sur ${s.windowDays} jours, aucun à vérifier.${stale}` };
  if (s.checked === 0) {
    return {
      tone: "red",
      text: `${when} : La Poste n'a donné le suivi d'aucun des ${s.due} colis à vérifier (${mainFailure(s.failures)}). Ces colis ne sont pas surveillés tant que l'accès au suivi La Poste n'est pas réglé.${stale}`,
    };
  }
  const stuck = s.stuck ? `, ${plural(s.stuck, "bloqué", "bloqués")}` : ", aucun bloqué";
  if (s.unreadable > 0) {
    return { tone: "amber", text: `${when} : ${s.checked} colis suivi${s.checked > 1 ? "s" : ""}${stuck} ; ${s.unreadable} colis sans réponse de La Poste (${mainFailure(s.failures)}).${stale}` };
  }
  return { tone: stale ? "amber" : "green", text: `${when} : ${s.checked} colis suivi${s.checked > 1 ? "s" : ""}${stuck}.${stale}` };
}
