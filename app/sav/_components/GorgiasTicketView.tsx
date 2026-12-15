"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GorgiasMessage, GorgiasTicketDetail } from "@/lib/sav/gorgias";
import type { GorgiasActionKind, GorgiasActionPreview } from "@/lib/sav/gorgiasActions";
import { channelWord } from "@/lib/sav/gorgiasText";
import { TICKET_STATUS_WORD } from "./GorgiasParts";
import { Banner, Btn, Chip, btnCls, cardCls, fieldCls, fmtDayTime, savApi } from "./ui";

type Detail = { ticket: GorgiasTicketDetail; writesEnabled: boolean; canReply: boolean };

const newOpKey = () => `gorgias-${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

// Same words as the reply drafts of the order file (lib/sav/replies.ts).
const HELLO = { fr: "Bonjour", de: "Guten Tag", en: "Hello" } as const;
const BYE = { fr: "Meilleures salutations,\nL'équipe Resell Lausanne", de: "Freundliche Grüsse\nIhr Resell Lausanne Team", en: "Kind regards,\nThe Resell Lausanne team" } as const;

/** The frame of a reply in the ticket's language: greeting with the first name, room to write, sign-off. */
function replyFrame(t: GorgiasTicketDetail): string {
  const lang = t.language === "de" || t.language === "en" ? t.language : "fr";
  const name = (t.reply.ok ? t.reply.toName : null) ?? t.customerName ?? "";
  const first = name.includes("@") ? "" : (name.trim().split(/\s+/)[0] ?? "");
  return `${HELLO[lang]}${first ? ` ${first}` : ""},\n\n\n\n${BYE[lang]}`;
}

const KIND_WORD: Record<GorgiasMessage["kind"], { label: string; tone: "slate" | "blue" | "amber"; box: string }> = {
  CUSTOMER: { label: "Client", tone: "slate", box: "border-slate-200 dark:border-slate-700" },
  AGENT: { label: "Équipe", tone: "blue", box: "border-sky-200 bg-sky-50/60 dark:border-sky-900 dark:bg-sky-950/40" },
  NOTE: { label: "Note interne", tone: "amber", box: "border-amber-200 bg-amber-50/70 dark:border-amber-900 dark:bg-amber-950/40" },
};

function MessageItem({ m }: { m: GorgiasMessage }) {
  const w = KIND_WORD[m.kind];
  return (
    <li className={`rounded-lg border px-3 py-2 text-sm ${w.box}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={w.tone}>{w.label}</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {m.senderName ?? m.senderEmail ?? ""}
          {m.createdAt ? `${m.senderName || m.senderEmail ? ", " : ""}${fmtDayTime(m.createdAt)}` : ""}
          {m.kind !== "NOTE" && m.channel ? ` · ${channelWord(m.channel)}` : ""}
        </span>
        {m.failed ? <Chip tone="red">Pas parti</Chip> : null}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-slate-900 dark:text-slate-100">{m.text || "(message sans texte)"}</p>
    </li>
  );
}

/**
 * "Note interne" or "Répondre au client", in two steps: the text, then exactly what will be written and to whom
 * (computed by the server on the live ticket), then the confirmation. The same key goes with every retry from
 * this window: Gorgias gets the message once.
 */
function ComposeModal({ ticket, kind, onClose, onDone }: { ticket: GorgiasTicketDetail; kind: GorgiasActionKind; onClose: () => void; onDone: (message: string) => void }) {
  const opKey = useRef(newOpKey());
  const [text, setText] = useState(kind === "REPLY" ? replyFrame(ticket) : "");
  const [preview, setPreview] = useState<GorgiasActionPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const call = useRef(0);
  const title = kind === "NOTE" ? "Note interne" : "Répondre au client";

  // What was previewed no longer matches what is typed. A preview still on its way is dropped, and so is its
  // "…": otherwise the button stays stuck and only closing the window (and losing the text) frees it.
  const edit = (v: string) => {
    setText(v);
    call.current += 1;
    setLoading(false);
    setPreview(null);
    setError(null);
    setCopied(false);
  };

  const look = async () => {
    const mine = ++call.current;
    setLoading(true);
    setError(null);
    try {
      const r = await savApi<{ preview: GorgiasActionPreview }>("/api/sav/gorgias/actions/preview", { kind, ticketId: ticket.id, text });
      if (mine === call.current) setPreview(r.preview);
    } catch (err) {
      if (mine === call.current) {
        setPreview(null);
        setError((err as Error).message);
      }
    } finally {
      if (mine === call.current) setLoading(false);
    }
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const r = await savApi<{ message: string }>("/api/sav/gorgias/actions", { kind, ticketId: ticket.id, text, opKey: opKey.current, expectedTo: preview.to });
      onDone(r.message);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    const value = preview?.text ?? text;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
      window.prompt("Copier le texte :", value);
    }
  };

  const allowed = preview?.authorization.ok === true;
  const refused = preview && !preview.authorization.ok ? preview.authorization.reason : null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto bg-black/40 p-4 sm:items-center" onClick={busy ? undefined : onClose}>
      <div className={`${cardCls} w-full max-w-2xl space-y-3`} role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {title}, ticket {ticket.id}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {ticket.subject ?? "Sans sujet"}
            {kind === "NOTE" ? " · visible seulement par l'équipe" : ""}
          </p>
        </div>

        <textarea
          value={text}
          onChange={(e) => edit(e.target.value)}
          rows={kind === "REPLY" ? 10 : 5}
          className={fieldCls}
          autoFocus
          aria-label={kind === "NOTE" ? "Texte de la note" : "Texte de la réponse"}
          placeholder={kind === "NOTE" ? "Pour l'équipe : ce qui a été vérifié, décidé ou promis…" : "Le texte de l'e-mail au client"}
        />

        {!preview ? (
          <Btn variant="primary" busy={loading} disabled={text.trim().length < 2} onClick={() => void look()}>
            Voir ce qui sera envoyé
          </Btn>
        ) : (
          <div className="space-y-2">
            <ul className="list-disc space-y-1 pl-5 text-sm text-slate-800 dark:text-slate-100">
              {preview.summary.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
            <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-slate-200 bg-slate-50 p-3 font-sans text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
              {preview.text}
            </pre>
            {refused ? <Banner tone="amber">{refused}</Banner> : null}
            {!preview.enabled ? <Banner tone="blue">Aperçu seulement : rien ne part d&apos;ici (actions SAV coupées). Copier le texte et l&apos;envoyer dans Gorgias.</Banner> : null}
            {!preview.enabled || refused ? (
              <div className="flex flex-wrap items-center gap-2">
                <Btn onClick={() => void copy()}>Copier le texte</Btn>
                <a href={preview.ticketUrl} target="_blank" rel="noreferrer" className={btnCls()}>
                  Ouvrir le ticket dans Gorgias
                </a>
                {copied ? <span className="text-sm text-emerald-700 dark:text-emerald-300">Copié.</span> : null}
              </div>
            ) : null}
          </div>
        )}

        {error ? <Banner tone="red">{error}</Banner> : null}

        <div className="flex flex-wrap justify-end gap-2">
          <Btn onClick={onClose} disabled={busy}>
            Fermer sans rien envoyer
          </Btn>
          {preview && error ? (
            // The ticket moved (new address, message already there…): read it again before anything else.
            <Btn busy={loading} disabled={busy} onClick={() => void look()}>
              Relire l&apos;aperçu
            </Btn>
          ) : null}
          {preview && allowed && preview.enabled ? (
            <Btn variant={preview.reversible ? "primary" : "danger"} busy={busy} onClick={() => void confirm()}>
              {kind === "NOTE" ? "Ajouter la note" : `Envoyer à ${preview.to}`}
            </Btn>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** One ticket: the conversation, the orders it is about, and the two buttons. */
export function GorgiasTicketView({ ticketId, onChanged }: { ticketId: number; onChanged?: () => void }) {
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [compose, setCompose] = useState<GorgiasActionKind | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const call = useRef(0);

  /** `fresh`: « Actualiser » asks Gorgias again instead of the server's short memory. */
  const load = useCallback(async (fresh = false) => {
    const mine = ++call.current;
    setLoading(true);
    try {
      const r = await savApi<Detail>(`/api/sav/gorgias/tickets/${ticketId}${fresh ? "?fresh=1" : ""}`);
      if (mine !== call.current) return;
      setData(r);
      setError(null);
    } catch (err) {
      if (mine === call.current) setError((err as Error).message);
    } finally {
      if (mine === call.current) setLoading(false);
    }
  }, [ticketId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) {
    return (
      <section className={`${cardCls} space-y-2 text-sm`}>
        {error ? (
          <>
            <Banner tone="red">{error}</Banner>
            <Btn busy={loading} onClick={() => void load()}>
              Réessayer
            </Btn>
          </>
        ) : (
          <span className="text-slate-500">Chargement du ticket…</span>
        )}
      </section>
    );
  }

  const t = data.ticket;
  const orders = t.orderNames;
  return (
    <section className={`${cardCls} space-y-3`}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={t.status === "open" ? "blue" : "slate"}>{TICKET_STATUS_WORD[t.status ?? ""] ?? t.status ?? "Ticket"}</Chip>
          {t.channel ? <Chip>{channelWord(t.channel)}</Chip> : null}
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Ticket {t.id}
            {t.createdAt ? `, ouvert le ${fmtDayTime(t.createdAt)}` : ""}
            {t.assignee ? ` · suivi par ${t.assignee}` : ""}
          </span>
        </div>
        <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{t.subject ?? `Ticket ${t.id}`}</h2>
        <p className="text-sm text-slate-700 dark:text-slate-200">
          {t.customerName ?? "Client"}
          {t.customerEmail ? <span className="break-all text-slate-500 dark:text-slate-400"> · {t.customerEmail}</span> : null}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {orders.map((name) => (
          <Link key={name} href={`/sav/commande?q=${encodeURIComponent(name)}`} className={btnCls("primary")}>
            Commande {name}
          </Link>
        ))}
        {t.customerEmail ? (
          <Link href={`/sav/commande?q=${encodeURIComponent(t.customerEmail)}`} className={btnCls()}>
            Commandes de ce client
          </Link>
        ) : null}
        <a href={t.url} target="_blank" rel="noreferrer" className={btnCls()}>
          Voir dans Gorgias
        </a>
        <Btn busy={loading} onClick={() => void load(true)}>
          Actualiser
        </Btn>
      </div>
      {orders.length === 0 && !t.customerEmail ? <p className="text-xs text-slate-500 dark:text-slate-400">Ni numéro de commande ni e-mail sur ce ticket : demander le numéro au client.</p> : null}

      {notice ? <Banner tone="green">{notice}</Banner> : null}
      {error ? <Banner tone="red">{error}</Banner> : null}

      {t.olderMessages > 0 ? (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {t.olderMessages} message(s) plus ancien(s) non affiché(s) : voir le ticket dans Gorgias.
        </p>
      ) : null}
      {t.messages.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun message sur ce ticket.</p> : null}
      <ol className="space-y-2">
        {t.messages.map((m) => (
          <MessageItem key={m.id} m={m} />
        ))}
      </ol>

      <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 dark:border-slate-700">
        <Btn onClick={() => setCompose("NOTE")}>Note interne</Btn>
        {data.canReply ? (
          <Btn variant="primary" onClick={() => setCompose("REPLY")}>
            Répondre au client
          </Btn>
        ) : null}
        {!data.writesEnabled ? <span className="text-xs text-slate-500 dark:text-slate-400">Aperçu seulement : rien ne part d&apos;ici tant que les actions SAV sont coupées.</span> : null}
      </div>
      {data.canReply && !t.reply.ok ? <p className="text-xs text-slate-500 dark:text-slate-400">{t.reply.reason}</p> : null}

      {compose ? (
        <ComposeModal
          ticket={t}
          kind={compose}
          onClose={() => setCompose(null)}
          onDone={(message) => {
            setCompose(null);
            setNotice(message);
            void load();
            onChanged?.();
          }}
        />
      ) : null}
    </section>
  );
}
