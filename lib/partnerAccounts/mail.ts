import type { Mailer } from "@/app/lib/mailer/types";
import type { RenderedMail } from "./emailTemplates";

/**
 * Sends through the existing mailer abstraction (Postmark). When no mailer is configured (or it refuses), nothing
 * is sent: the caller gets `sent: false` and returns the link to the staff member in the UI, so invitations still
 * work. The link itself is never logged.
 */

export type MailDelivery = { sent: boolean; reason: string | null };

export type MailerLike = Pick<Mailer, "sendRawEmail">;

export async function sendAccountMail(to: string, mail: RenderedMail, mailer?: MailerLike): Promise<MailDelivery> {
  try {
    const m = mailer ?? (await import("@/app/lib/mailer")).getMailer();
    // A partner's mail always goes to the partner: POSTMARK_OVERRIDE_TO (test redirection of customer mails) is not applied.
    const result = await m.sendRawEmail({ to, subject: mail.subject, textBody: mail.textBody, htmlBody: mail.htmlBody, ignoreOverride: true });
    if (result.ok) return { sent: true, reason: null };
    console.warn(`[partner-accounts] mail not sent (${result.skipped ? "mailer not configured" : "provider refused"}); the link is returned to the caller.`);
    return { sent: false, reason: result.skipped ? "MAIL_NOT_CONFIGURED" : "MAIL_REFUSED" };
  } catch (err) {
    console.warn("[partner-accounts] mail not sent (error):", (err as Error)?.message ?? err);
    return { sent: false, reason: "MAIL_ERROR" };
  }
}
