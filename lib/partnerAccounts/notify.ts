import { renderNotificationMail, type NotificationKind } from "./emailTemplates";
import { resolvePortalBaseUrl } from "./baseUrl";
import { sendAccountMail, type MailerLike } from "./mail";
import type { AccountsDb } from "./types";

/**
 * Notification preferences, stored per user (PartnerUser.notifyOnSale / notifyOnPayout, both on by default).
 * The sale and payout code calls `notifyPartnerUsers` when it records the event; this module does not read
 * sales or payouts itself.
 */

export type Recipient = { id: string; email: string; name: string | null };

const FIELD: Record<NotificationKind, "notifyOnSale" | "notifyOnPayout"> = { SALE: "notifyOnSale", PAYOUT: "notifyOnPayout" };
/** Where the button of the email lands: the sales list, or the balance and statements. */
const PORTAL_PATH: Record<NotificationKind, string> = { SALE: "/partners/sales", PAYOUT: "/partners/solde" };

/** Active users of the partner who asked for this kind of email. */
export async function listNotificationRecipients(db: AccountsDb, partnerId: string, kind: NotificationKind): Promise<Recipient[]> {
  const users = await db.partnerUser.findMany({
    where: { partnerId, status: "ACTIVE", [FIELD[kind]]: true },
    select: { id: true, email: true, name: true },
  });
  return users.map((u) => ({ id: String(u.id), email: String(u.email), name: u.name ?? null }));
}

export async function notifyPartnerUsers(
  db: AccountsDb,
  input: { partnerId: string; partnerName: string; kind: NotificationKind; lines: string[] },
  mailer?: MailerLike
): Promise<{ attempted: number; sent: number }> {
  const recipients = await listNotificationRecipients(db, input.partnerId, input.kind);
  const base = resolvePortalBaseUrl();
  let sent = 0;
  for (const r of recipients) {
    const mail = renderNotificationMail({
      to: r.email,
      name: r.name,
      kind: input.kind,
      partnerName: input.partnerName,
      lines: input.lines,
      portalUrl: base ? `${base}${PORTAL_PATH[input.kind]}` : null,
    });
    const delivery = await sendAccountMail(r.email, mail, mailer);
    if (delivery.sent) sent += 1;
  }
  return { attempted: recipients.length, sent };
}
