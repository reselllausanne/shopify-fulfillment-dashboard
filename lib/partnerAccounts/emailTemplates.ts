/**
 * Emails of the partner accounts: French, short, plain. Each template returns a subject, a text body and a
 * small HTML body (no images, no tracking).
 */

export type RenderedMail = { subject: string; textBody: string; htmlBody: string };

const BRAND = "Resell Lausanne";

const esc = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function greeting(name?: string | null): string {
  const n = String(name ?? "").trim();
  return n ? `Bonjour ${n},` : "Bonjour,";
}

function html(paragraphs: string[], action?: { label: string; url: string }): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 14px">${esc(p)}</p>`).join("");
  const button = action
    ? `<p style="margin:20px 0"><a href="${esc(action.url)}" style="background:#02C73A;color:#04220D;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px;display:inline-block">${esc(action.label)}</a></p>` +
      `<p style="margin:0 0 14px;color:#56615A;font-size:13px">Lien : ${esc(action.url)}</p>`
    : "";
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#141A16;max-width:520px">${body}${button}<p style="margin:24px 0 0;color:#56615A;font-size:13px">${BRAND}</p></div>`;
}

export type InvitationMailInput = {
  to: string;
  name?: string | null;
  partnerName: string;
  /** Who sent the invitation (a team member's name, or the company when staff did). */
  inviterName?: string | null;
  role: "OWNER" | "MEMBER";
  link: string;
};

export function renderInvitationMail(input: InvitationMailInput): RenderedMail {
  const owner = input.role === "OWNER";
  const subject = owner ? `Votre espace partenaire ${BRAND} est prêt` : `Invitation à l'espace partenaire de ${input.partnerName}`;
  const lead = owner
    ? `Un espace partenaire a été créé pour ${input.partnerName}. Vous en êtes le propriétaire.`
    : `${input.inviterName?.trim() || input.partnerName} vous invite à rejoindre l'espace partenaire de ${input.partnerName}.`;
  const lines = [greeting(input.name), lead, "Choisissez votre mot de passe avec le lien ci-dessous. Il est valable 72 heures et ne fonctionne qu'une fois.", "Si vous n'attendiez pas ce message, ignorez-le."];
  return {
    subject,
    textBody: `${lines[0]}\n\n${lines[1]}\n\n${lines[2]}\n${input.link}\n\n${lines[3]}\n\n${BRAND}\n`,
    htmlBody: html(lines, { label: "Choisir mon mot de passe", url: input.link }),
  };
}

export type ResetMailInput = { to: string; name?: string | null; link: string };

export function renderResetMail(input: ResetMailInput): RenderedMail {
  const lines = [
    greeting(input.name),
    "Vous avez demandé à réinitialiser votre mot de passe. Le lien ci-dessous est valable 1 heure et ne fonctionne qu'une fois.",
    "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre mot de passe reste inchangé.",
  ];
  return {
    subject: `Réinitialisation de votre mot de passe ${BRAND}`,
    textBody: `${lines[0]}\n\n${lines[1]}\n${input.link}\n\n${lines[2]}\n\n${BRAND}\n`,
    htmlBody: html(lines, { label: "Choisir un nouveau mot de passe", url: input.link }),
  };
}

export type NotificationKind = "SALE" | "PAYOUT";

export type NotificationMailInput = {
  to: string;
  name?: string | null;
  kind: NotificationKind;
  partnerName: string;
  /** One line per sale or payout, already formatted by the caller. */
  lines: string[];
  portalUrl?: string | null;
};

export function renderNotificationMail(input: NotificationMailInput): RenderedMail {
  const sale = input.kind === "SALE";
  const subject = sale ? "Une de vos paires a été vendue" : "Un versement a été effectué";
  const lead = sale ? "Vente enregistrée pour votre dépôt :" : "Versement enregistré pour votre dépôt :";
  const body = [greeting(input.name), lead, ...input.lines.slice(0, 20)];
  const footer = "Vous pouvez désactiver cet e-mail dans Mon compte, rubrique Notifications.";
  return {
    subject,
    textBody: `${body.join("\n")}\n${input.portalUrl ? `\n${input.portalUrl}\n` : ""}\n${footer}\n\n${BRAND}\n`,
    htmlBody: html([...body, footer], input.portalUrl ? { label: "Ouvrir mon espace", url: input.portalUrl } : undefined),
  };
}
