import type { ActorRole } from "./actionRules";
import {
  GORGIAS_NOT_CONFIGURED,
  addInternalNote,
  canWriteGorgias,
  gorgiasConfig,
  getTicketDetail,
  sendEmailReply,
  type GorgiasDeps,
  type GorgiasTicketDetail,
} from "./gorgias";

/**
 * The two Gorgias buttons of the SAV screens, in two steps like every SAV action: what will be written (read
 * only, always available), then the confirmation.
 *
 * - "Note interne": a note on the ticket, for the team only. Signed with who wrote it.
 * - "Répondre au client": an e-mail on the ticket, sent by Gorgias from the shop's address. Cannot be recalled.
 *
 * Execution is refused unless SAV_ACTIONS_ENABLED is set (and Gorgias configured), before any call. The ticket
 * is read again at the click: the address shown in the preview must still be the one used. The operation key
 * goes on the message (`external_id`): a retry with the same key finds the message already there and does not
 * send twice.
 */

export type GorgiasActionKind = "NOTE" | "REPLY";
export const GORGIAS_ACTION_KINDS: readonly GorgiasActionKind[] = ["NOTE", "REPLY"];

export type GorgiasActionInput = { kind: GorgiasActionKind; ticketId: number; text: string };

export type GorgiasActionPreview = {
  kind: GorgiasActionKind;
  ticketId: number;
  ticketSubject: string | null;
  ticketUrl: string;
  /** Exactly what is written on the ticket. */
  text: string;
  /** For a reply: where the e-mail goes, from which address, with which subject. */
  to: string | null;
  toName: string | null;
  from: string | null;
  subject: string | null;
  /** What happens, in plain sentences. */
  summary: string[];
  /** False for a reply: an e-mail sent cannot be recalled. */
  reversible: boolean;
  /** Whether the app may send at all (SAV_ACTIONS_ENABLED and Gorgias configured). */
  enabled: boolean;
  authorization: { ok: true } | { ok: false; reason: string };
};

export type GorgiasActionDone = { message: string; messageId: number | null; repeated: boolean };

export class GorgiasActionError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

export const GORGIAS_TEXT_MIN = 2;
export const GORGIAS_TEXT_MAX = 5_000;
export const GORGIAS_SENDING_OFF = "Rien ne part d'ici tant que les actions SAV sont coupées (SAV_ACTIONS_ENABLED) : copier le texte et l'envoyer dans Gorgias.";

const WHO: Record<ActorRole, string> = { admin: "Théo", sav: "SAV", logistics: "Entrepôt" };

/** A note says who wrote it, from the app. */
export const signedNote = (text: string, role: ActorRole): string => `${text.trim()}\n\n(${WHO[role] ?? role}, depuis l'app)`;

/** Body of a preview or an execution → the action asked, or null when it is not readable. */
export function readGorgiasActionInput(body: Record<string, unknown>): GorgiasActionInput | null {
  const kind = String(body.kind ?? "").toUpperCase() as GorgiasActionKind;
  if (!GORGIAS_ACTION_KINDS.includes(kind)) return null;
  const ticketId = Number.parseInt(String(body.ticketId ?? ""), 10);
  if (!Number.isFinite(ticketId) || ticketId <= 0 || String(ticketId) !== String(body.ticketId ?? "").trim()) return null;
  const text = typeof body.text === "string" ? body.text.replace(/\r\n?/g, "\n").trim() : "";
  return { kind, ticketId, text };
}

/** Keys being sent right now in this process: a double click waits for the first one. */
const sending = new Set<string>();

export function createGorgiasActions(deps: GorgiasDeps = {}) {
  const env = () => deps.env ?? process.env;

  async function plan(input: GorgiasActionInput, role: ActorRole): Promise<{ preview: GorgiasActionPreview; ticket: GorgiasTicketDetail }> {
    if (!gorgiasConfig(env())) throw new GorgiasActionError(GORGIAS_NOT_CONFIGURED, 503);
    const text = input.text.trim();
    if (text.length < GORGIAS_TEXT_MIN) throw new GorgiasActionError("Écrire le texte d'abord.");
    if (text.length > GORGIAS_TEXT_MAX) throw new GorgiasActionError(`Texte trop long : ${GORGIAS_TEXT_MAX} caractères au plus.`);
    // Never from the screens' memory: the preview and the click see the ticket as it is now.
    const res = await getTicketDetail(input.ticketId, { ...deps, cache: null });
    // Gorgias refusing the key (401) must not reach the browser as a 401: the screens read that as "session expired".
    if (!res.ok) throw new GorgiasActionError(res.error, res.status && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429 ? res.status : 502);
    const t = res.data;
    const named = `ticket ${t.id}${t.subject ? ` « ${t.subject} »` : ""}`;
    const base = { kind: input.kind, ticketId: t.id, ticketSubject: t.subject, ticketUrl: t.url, enabled: canWriteGorgias(env()) };

    if (input.kind === "NOTE") {
      return {
        ticket: t,
        preview: {
          ...base,
          text: signedNote(text, role),
          to: null,
          toName: null,
          from: null,
          subject: null,
          summary: [`Note interne ajoutée au ${named}.`, "Visible seulement par l'équipe dans Gorgias : le client ne la reçoit pas."],
          reversible: true,
          authorization: { ok: true },
        },
      };
    }

    const route = t.reply;
    const authorization: GorgiasActionPreview["authorization"] =
      role === "logistics" ? { ok: false, reason: "Seuls le SAV et Théo répondent aux clients." } : route.ok ? { ok: true } : { ok: false, reason: route.reason };
    return {
      ticket: t,
      preview: {
        ...base,
        text,
        to: route.ok ? route.to : null,
        toName: route.ok ? route.toName : null,
        from: route.ok ? route.from : null,
        subject: route.ok ? route.subject : null,
        summary: route.ok
          ? [
              `E-mail à ${route.toName ? `${route.toName} <${route.to}>` : route.to}, envoyé par Gorgias depuis ${route.from}.`,
              `Sujet : ${route.subject}`,
              `Le message s'ajoute au ${named}.`,
              "Un e-mail envoyé ne peut pas être repris.",
            ]
          : [route.reason],
        reversible: false,
        authorization,
      },
    };
  }

  async function preview(input: GorgiasActionInput, role: ActorRole): Promise<GorgiasActionPreview> {
    return (await plan(input, role)).preview;
  }

  async function execute(input: GorgiasActionInput & { opKey: string; expectedTo?: string | null }, role: ActorRole): Promise<GorgiasActionDone> {
    if (!canWriteGorgias(env())) throw new GorgiasActionError(GORGIAS_SENDING_OFF, 403);
    const opKey = String(input.opKey ?? "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(opKey)) throw new GorgiasActionError("Clé d'opération invalide : recharger la page.");
    if (sending.has(opKey)) throw new GorgiasActionError("Envoi en cours : patienter quelques secondes puis recharger le ticket.", 409);
    sending.add(opKey);
    try {
      const { preview: p, ticket } = await plan(input, role);
      if (!p.authorization.ok) throw new GorgiasActionError(p.authorization.reason, 403);
      const already = ticket.messages.find((m) => m.externalId === opKey);
      // Already on the ticket but not delivered: never sent again from here, never called "sent" either.
      if (already?.failed) throw new GorgiasActionError("Ce message est déjà sur le ticket, mais Gorgias n'a pas pu l'envoyer : le renvoyer depuis Gorgias (rien n'est renvoyé d'ici).", 409);
      if (already) return { message: input.kind === "NOTE" ? "Cette note est déjà sur le ticket." : "Cette réponse est déjà partie.", messageId: already.id, repeated: true };
      // What is sent is what was shown: a new address since the preview is read again first.
      const expected = String(input.expectedTo ?? "").trim().toLowerCase();
      if (input.kind === "REPLY" && expected && expected !== p.to) {
        throw new GorgiasActionError(`Le destinataire a changé depuis l'aperçu (${p.to ?? "inconnu"} maintenant) : relire avant d'envoyer.`, 409);
      }
      const res =
        input.kind === "NOTE"
          ? await addInternalNote(ticket.id, p.text, deps, { externalId: opKey })
          : await sendEmailReply(ticket.id, { from: p.from!, to: p.to!, toName: p.toName, subject: p.subject!, text: p.text, externalId: opKey }, deps);
      if (!res.ok) throw new GorgiasActionError(res.error, res.status === 403 ? 403 : 502);
      return { message: input.kind === "NOTE" ? "Note ajoutée au ticket dans Gorgias." : "Réponse envoyée au client par Gorgias.", messageId: res.data.id, repeated: false };
    } finally {
      sending.delete(opKey);
    }
  }

  return { preview, execute };
}

/** The Gorgias buttons wired to the real account (process.env, global fetch). */
export const gorgiasActions = createGorgiasActions();
