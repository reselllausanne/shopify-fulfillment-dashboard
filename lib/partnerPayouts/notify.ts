import { getMailer } from "@/app/lib/mailer";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { maskIban } from "./iban";
import type { ProfileChange } from "./profile";

/**
 * Notices sent when bank details change. Injected into saveProfile so tests (and a dry run) send nothing:
 * the default sender below is only wired by the API route. Never throws, never carries a whole IBAN.
 */

export type ProfileNotice = {
  partnerId: string;
  partnerName: string;
  kind: Extract<ProfileChange, { ok: true }>["kind"];
  /** IBAN as it will be used (masked in every message). */
  iban: string;
  holdUntil: Date | null;
  /** Emails of the partner's users. */
  recipients: string[];
};

export type ProfileNotifier = (notice: ProfileNotice) => Promise<void>;

export const noNotifier: ProfileNotifier = async () => undefined;

export const defaultNotifier: ProfileNotifier = async (n) => {
  const masked = maskIban(n.iban);
  const held = n.kind === "CHANGE_HELD";
  // Staff: a push when ntfy is configured (no-op otherwise).
  await notifyNtfy({
    title: held ? `Changement d'IBAN : ${n.partnerName}` : `Coordonnées bancaires : ${n.partnerName}`,
    message: held ? `Nouvel IBAN ${masked}, en attente de 48 h puis à valider dans Trésorerie.` : `IBAN ${masked} saisi, à valider dans Trésorerie.`,
    priority: held ? "high" : "default",
    tags: ["bank"],
    dedupeKey: `partner-payout-profile:${n.partnerId}:${n.iban.slice(-6)}`,
    dedupeTtlMs: 60_000,
  });
  // The partner's own users: they know at once if it was not them.
  if (n.recipients.length === 0) return;
  let mailer;
  try {
    mailer = getMailer();
  } catch {
    return;
  }
  const subject = held ? "Changement de vos coordonnées bancaires" : "Vos coordonnées bancaires ont été enregistrées";
  const textBody = held
    ? `Bonjour,\n\nUn nouvel IBAN (${masked}) a été enregistré pour ${n.partnerName}. Par sécurité, il ne sera utilisé qu'après 48 heures et une validation de notre équipe ; aucun versement n'est fait pendant ce délai.\n\nSi vous n'êtes pas à l'origine de ce changement, répondez à cet e-mail tout de suite.\n\nResell Lausanne`
    : `Bonjour,\n\nVos coordonnées bancaires (${masked}) ont été enregistrées pour ${n.partnerName}. Notre équipe les valide avant le premier versement.\n\nResell Lausanne`;
  for (const to of n.recipients) {
    try {
      await mailer.sendRawEmail({ to, subject, textBody, ignoreOverride: true });
    } catch {
      // A mail that cannot leave never undoes the change.
    }
  }
};
