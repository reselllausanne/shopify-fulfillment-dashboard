"use client";

import { useEffect, useMemo, useState } from "react";
import type { GalaxusFile } from "@/lib/sav/galaxusFile";
import { galaxusDraft, placeholdersLeft, templateKey, templateTitle, type CreditNoteDone, type GalaxusLang } from "@/lib/sav/galaxusReplies";
import { CREDIT_NOTE_ACTION, GALAXUS_ACCOUNTING_EMAIL, type GalaxusAnswer, type GalaxusTopic, type Verdict } from "@/lib/sav/galaxusRules";
import type { SavRequestRow } from "@/lib/sav/requests";
import { AskModal, type AskState } from "../_components/AskModal";
import { Banner, Btn, Chip, RequestLine, btnCls, cardCls, fieldCls, fmtDay, fmtMoney, savApi } from "../_components/ui";

/**
 * The file of one Galaxus order, for the mails of Galaxus's customer service: where each article is, what to answer
 * them by subject, and the credit note when one is owed. The SAV makes the credit note itself (decision of Théo,
 * 2026-12-17); asking Théo stays for what is not hers to decide.
 */

const TOPICS: { id: GalaxusTopic; label: string }[] = [
  { id: "STATUS", label: "Où en est la commande ?" },
  { id: "CANCEL", label: "Annulation" },
  { id: "NOT_RECEIVED", label: "Colis pas reçu, perdu" },
  { id: "WRONG_ITEM", label: "Mauvais article, manque, en trop" },
  { id: "ADDRESS", label: "Changer l'adresse" },
  { id: "CREDIT", label: "Facture, note de crédit" },
];

const VERDICT: Record<Verdict, { label: string; tone: "green" | "amber" | "slate" }> = {
  OK: { label: "Répondre", tone: "green" },
  ASK: { label: "Accord de Théo", tone: "amber" },
  NO: { label: "Non, ou rien à faire", tone: "slate" },
};

/** The Galaxus templates, in the order of the list (docs/sav/modeles.json). */
const TEMPLATE_KEYS = ["G1", "G2", "G2b", "G4", "G5", "G6", "G7", "15", "15b", "G3", "G3b"];

const lineName = (title: string, size: string | null) => `${title}${size ? ` (${size})` : ""}`;

function CopyBox({ text, onReset, changed }: { text: string; onReset: () => void; changed: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [text]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      window.prompt("Copier le texte :", text);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Btn variant="primary" onClick={() => void copy()}>
        Copier le texte
      </Btn>
      <Btn onClick={onReset} disabled={!changed}>
        Revenir au modèle
      </Btn>
      {copied ? <span className="text-sm text-emerald-700 dark:text-emerald-300">Copié. À relire avant l&apos;envoi.</span> : null}
    </div>
  );
}

export function GalaxusCard({ file, onChanged, onReload }: { file: GalaxusFile; onChanged: (f: GalaxusFile) => void; onReload: () => void }) {
  const a = file.assessment;
  const quote = a.creditNote;
  const [topic, setTopic] = useState<GalaxusTopic>(quote ? "CREDIT" : "STATUS");
  const [lang, setLang] = useState<GalaxusLang>("de");
  const answer: GalaxusAnswer | null = a.answers.find((x) => x.topic === topic) ?? null;
  const [key, setKey] = useState<string>(templateKey(answer?.template) ?? "G2");
  const [text, setText] = useState("");
  const [ask, setAsk] = useState<AskState | null>(null);
  const [notice, setNotice] = useState<{ tone: "green" | "amber" | "red"; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // The last credit note made: what G3 and G3b quote.
  const lastNote = [...file.creditNotes].reverse().find((c) => !c.settled) ?? null;
  const noteDone: CreditNoteDone | null = lastNote
    ? {
        number: lastNote.number,
        amount: lastNote.amount,
        invoices: Array.from(new Set(file.invoices.filter((i) => i.number && lastNote.lines.some((l) => i.lineIds.includes(l.lineId))).map((i) => i.number as string))),
      }
    : null;
  const draft = useMemo(() => galaxusDraft({ key, lang, facts: file, assessment: a, creditNote: noteDone }) ?? "", [key, lang, file, a, noteDone?.number]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setText(draft), [draft]);
  const left = placeholdersLeft(text);

  const pickTopic = (t: GalaxusTopic) => {
    setTopic(t);
    const k = templateKey(a.answers.find((x) => x.topic === t)?.template);
    if (k) setKey(k);
  };

  // The credit note asked or made for the amount owed now, if any (a refusal of Théo stands).
  const creditRequest = quote ? (file.requests.find((r) => r.action === CREDIT_NOTE_ACTION && r.status !== "WITHDRAWN" && r.amount !== null && Math.abs(r.amount - quote.gross) < 0.005) ?? null) : null;
  const otherRequests = file.requests.filter((r) => r.id !== creditRequest?.id);
  const [checked, setChecked] = useState(false);
  // The check is made for one order: never carried over to the next file shown.
  useEffect(() => setChecked(false), [file.galaxusOrderId, quote?.gross]);

  const makeCredit = async () => {
    setBusy("make");
    setNotice(null);
    try {
      const r = await savApi<{ item: SavRequestRow }>("/api/sav/galaxus/credit-note", { order: file.galaxusOrderId });
      onChanged({ ...file, requests: [r.item, ...file.requests.filter((x) => x.id !== r.item.id)] });
      setBusy(null);
      await download(r.item.id);
    } catch (err) {
      setNotice({ tone: "red", text: (err as Error).message });
      setBusy(null);
    }
  };

  const markSettled = async (undo: boolean) => {
    if (!undo && !window.confirm("Noter cette note de crédit comme déjà réglée ? Plus rien ne sera dû sur cette commande dans l'outil.")) return;
    setBusy("settled");
    setNotice(null);
    try {
      await savApi("/api/sav/galaxus/credit-note", { order: file.galaxusOrderId, ...(undo ? { unsettle: true } : { settled: true }) });
      setNotice({ tone: "green", text: undo ? "Mention retirée : la note de crédit est de nouveau due." : "Notée comme déjà réglée." });
      onReload();
    } catch (err) {
      setNotice({ tone: "red", text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const download = async (requestId: string) => {
    setBusy(`pdf:${requestId}`);
    setNotice(null);
    try {
      const res = await fetch(`/api/sav/galaxus/credit-note?order=${encodeURIComponent(file.galaxusOrderId)}&request=${encodeURIComponent(requestId)}`, { cache: "no-store" });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error ?? "La note de crédit n'a pas pu être faite : réessayer.");
      }
      const name = res.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ?? `note-de-credit-${file.galaxusOrderId}.pdf`;
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setNotice({ tone: "green", text: `${name} téléchargé. Ensuite : l'envoyer à ${GALAXUS_ACCOUNTING_EMAIL} (modèle G3b), puis répondre au support Galaxus (modèle G3).` });
      setTopic("CREDIT");
      setKey("G3b");
      onReload();
    } catch (err) {
      setNotice({ tone: "red", text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const withdraw = async (r: SavRequestRow) => {
    setBusy(r.id);
    try {
      const res = await savApi<{ item: SavRequestRow }>(`/api/sav/requests/${r.id}`, { action: "withdraw" });
      onChanged({ ...file, requests: file.requests.map((x) => (x.id === r.id ? res.item : x)) });
    } catch (err) {
      setNotice({ tone: "red", text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className={`${cardCls} space-y-3`}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Commande Galaxus {file.galaxusOrderId}</h2>
          <span className="text-sm text-slate-500 dark:text-slate-400">
            du {fmtDay(file.orderedAt)}
            {file.orderNumber !== file.galaxusOrderId ? ` · n° client ${file.orderNumber}` : ""}
          </span>
          <Chip tone="blue">{file.direct ? "Livrée par nous au client" : "Livrée à l'entrepôt Galaxus"}</Chip>
          {file.express ? <Chip tone="amber">Express</Chip> : null}
          {a.late ? <Chip tone="red">En retard</Chip> : null}
          {file.cancelledAt ? <Chip tone="red">Annulée le {fmtDay(file.cancelledAt)}</Chip> : null}
          {quote ? <Chip tone="amber">Note de crédit due</Chip> : null}
        </div>
        <div className="text-sm text-slate-600 dark:text-slate-300">{file.direct ? `Client : ${file.customer || "inconnu"}` : "Destinataire : entrepôt Galaxus"}</div>
        <Banner tone={a.late ? "red" : "slate"}>{a.headline}</Banner>

        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-700 dark:border-slate-700">
          {file.lines.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 font-medium text-slate-900 dark:text-slate-100">
                {l.quantity > 1 ? `${l.quantity} × ` : ""}
                {lineName(l.title, l.size)}
              </span>
              <span className="text-slate-600 dark:text-slate-300">{fmtMoney(l.unitGross * l.quantity)} TTC</span>
              <span className="w-full text-xs text-slate-500 dark:text-slate-400">
                Expédiée {l.shipped}/{l.quantity} · facturée à Galaxus {l.invoiced}/{l.quantity}
                {l.promisedBy ? ` · promise au client pour le ${fmtDay(l.promisedBy)}` : ""}
                {l.closedAt ? ` · position fermée par Galaxus le ${fmtDay(l.closedAt)}` : ""}
                {l.gtin ? ` · EAN ${l.gtin}` : ""}
              </span>
            </li>
          ))}
        </ul>

        <div className="text-sm">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Article par article</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-slate-800 dark:text-slate-100">
            {a.unitWords.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>

        {file.shipments.length > 0 ? (
          <div className="text-sm text-slate-700 dark:text-slate-200">
            <span className="font-medium">Colis : </span>
            {file.shipments.map((s, i) => (
              <span key={i}>
                {i > 0 ? " · " : ""}
                {s.tracking ? (
                  s.trackingUrl ? (
                    <a href={s.trackingUrl} target="_blank" rel="noreferrer" className="underline">
                      {s.tracking}
                    </a>
                  ) : (
                    s.tracking
                  )
                ) : (
                  "sans numéro"
                )}
                {s.carrier ? ` (${s.carrier})` : ""}
                {s.shippedAt ? `, parti le ${fmtDay(s.shippedAt)}` : ""}
                {s.toldGalaxusAt ? `, Galaxus informé le ${fmtDay(s.toldGalaxusAt)}` : ", Galaxus pas encore informé"}
              </span>
            ))}
          </div>
        ) : null}

        <div className="text-sm text-slate-700 dark:text-slate-200">
          <span className="font-medium">Facture à Galaxus : </span>
          {file.invoices.length ? file.invoices.map((i) => `${i.number ?? "sans numéro"} le ${fmtDay(i.at)}`).join(" · ") : "pas encore facturée."}
        </div>

        {file.cancelRequests.length > 0 || file.supplierCancelsSentAt.length > 0 ? (
          <div className="text-sm text-slate-700 dark:text-slate-200">
            <span className="font-medium">Annulations : </span>
            {[
              ...file.cancelRequests.map((c) => `demandée par Galaxus le ${fmtDay(c.at)}, ${c.accepted === null ? "pas encore répondue" : c.accepted ? `acceptée le ${fmtDay(c.answeredAt)}` : `refusée le ${fmtDay(c.answeredAt)}`}`),
              ...file.supplierCancelsSentAt.map((at) => `annoncée par nous à Galaxus le ${fmtDay(at)}`),
            ].join(" · ")}
          </div>
        ) : null}

        {file.returns.length > 0 ? (
          <div className="text-sm text-slate-700 dark:text-slate-200">
            <span className="font-medium">Retours : </span>
            {file.returns.map((r) => `${r.kind === "UNDELIVERABLE" ? "colis revenu, non distribuable" : "retour"} le ${fmtDay(r.at)} (${r.status})`).join(" · ")}
          </div>
        ) : null}

        {file.creditNotes.length > 0 ? (
          <div className="space-y-1 text-sm text-slate-700 dark:text-slate-200">
            <span className="font-medium">Notes de crédit faites : </span>
            {file.creditNotes.map((c) => (
              <div key={`${c.number}-${c.at}`} className="flex flex-wrap items-center gap-2">
                <span>
                  {c.settled ? "Déjà réglée" : c.number}, {fmtMoney(c.amount)} TTC, le {fmtDay(c.at)}
                </span>
                {c.settled ? (
                  <Btn busy={busy === "settled"} disabled={busy !== null} onClick={() => void markSettled(true)}>
                    Retirer cette mention
                  </Btn>
                ) : null}
                {c.requestId ? (
                  <Btn busy={busy === `pdf:${c.requestId}`} disabled={busy !== null} onClick={() => void download(c.requestId!)}>
                    Télécharger à nouveau
                  </Btn>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Btn onClick={() => setAsk({ action: null, lineId: null, text: "", amount: null, urgent: false })}>Demander à Théo</Btn>
        </div>
      </section>

      {otherRequests.length > 0 ? (
        <section className={`${cardCls} space-y-2`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Demandes à Théo sur cette commande</h2>
          {otherRequests.map((r) => (
            <RequestLine key={r.id} item={r} currency="CHF">
              {r.status === "OPEN" ? (
                <Btn busy={busy === r.id} onClick={() => void withdraw(r)}>
                  Retirer la demande
                </Btn>
              ) : null}
            </RequestLine>
          ))}
        </section>
      ) : null}

      {notice ? <Banner tone={notice.tone}>{notice.text}</Banner> : null}

      <section className={`${cardCls} space-y-3`}>
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Que demande Galaxus ?</h2>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Demande de Galaxus">
          {TOPICS.map((t) => (
            <button key={t.id} type="button" onClick={() => pickTopic(t.id)} aria-pressed={topic === t.id} className={btnCls(topic === t.id ? "primary" : "plain")}>
              {t.label}
            </button>
          ))}
        </div>

        {answer ? (
          <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone={VERDICT[answer.verdict].tone}>{VERDICT[answer.verdict].label}</Chip>
              {answer.template ? <span className="text-xs text-slate-500 dark:text-slate-400">Modèle : {answer.template}</span> : null}
            </div>
            <p className="mt-1 text-sm text-slate-800 dark:text-slate-100">{answer.todo}</p>
            {answer.verdict === "ASK" && topic !== "CREDIT" ? (
              <div className="mt-2">
                <Btn variant="primary" onClick={() => setAsk({ action: `GALAXUS_${topic}`, lineId: null, text: `Galaxus ${file.galaxusOrderId} : ${answer.todo}`, amount: null, urgent: false })}>
                  Demander à Théo
                </Btn>
              </div>
            ) : null}
          </div>
        ) : null}

        {topic === "STATUS" ? <p className="text-xs text-slate-500 dark:text-slate-400">Galaxus attend une réponse sous 24 h (sinon « Friendly Reminder »). Les dates du portail Galaxus sont mises à jour par Théo.</p> : null}

        {topic === "CREDIT" && quote ? (
          <div className="space-y-2 rounded-lg border border-amber-300 p-3 dark:border-amber-700">
            <div className="text-sm font-medium text-slate-900 dark:text-slate-100">Note de crédit due : {fmtMoney(quote.gross)} TTC</div>
            <ul className="space-y-0.5 text-sm text-slate-700 dark:text-slate-200">
              {quote.lines.map((l) => (
                <li key={l.lineId}>
                  {l.quantity} × {lineName(l.title, l.size)} : {fmtMoney(l.net)} HT + TVA {l.vatRate} % ({l.why}){l.invoice ? `, facture ${l.invoice}` : ""}
                </li>
              ))}
              {quote.shipping ? <li>Frais de livraison facturés : {fmtMoney(quote.shipping.net)} HT</li> : null}
            </ul>
            {creditRequest ? <RequestLine item={creditRequest} currency="CHF" /> : null}
            {a.situation === "CAME_BACK" ? <p className="text-xs text-amber-800 dark:text-amber-200">Le colis est revenu chez nous : la paire est de nouveau en stock. La note de crédit abandonne cette vente : ne pas la faire si Galaxus demande un renvoi.</p> : null}
            {creditRequest?.status === "REFUSED" ? (
              <span className="text-sm text-slate-600 dark:text-slate-300">Théo a refusé cette note de crédit : ne pas la faire. {creditRequest.answer ?? ""}</span>
            ) : creditRequest?.status === "APPROVED" ? (
              <div className="flex flex-wrap gap-2">
                <Btn variant="primary" busy={busy === `pdf:${creditRequest.id}`} disabled={busy !== null} onClick={() => void download(creditRequest.id)}>
                  Télécharger la note de crédit (PDF)
                </Btn>
              </div>
            ) : (
              <div className="space-y-2">
                <label className="flex items-start gap-2 text-sm text-slate-800 dark:text-slate-100">
                  <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
                  <span>J&apos;ai regardé les mails de Galaxus (Gorgias) sur cette commande : aucune note de crédit déjà demandée, faite ou payée.</span>
                </label>
                <div className="flex flex-wrap gap-2">
                  <Btn variant="primary" busy={busy === "make"} disabled={busy !== null || !checked} onClick={() => void makeCredit()}>
                    Faire la note de crédit (PDF)
                  </Btn>
                  <Btn busy={busy === "settled"} disabled={busy !== null} onClick={() => void markSettled(false)}>
                    Déjà réglée, rien à faire
                  </Btn>
                </div>
              </div>
            )}
            <ol className="list-decimal space-y-0.5 pl-5 text-xs text-slate-600 dark:text-slate-300">
              <li>Vérifier dans Gorgias qu&apos;elle n&apos;est pas déjà réglée (les notes faites hors de cette fiche ne sont pas connues ici). Si elle l&apos;est : « Déjà réglée ».</li>
              <li>Faire la note de crédit : le montant est calculé ici, jamais tapé. Le PDF se télécharge.</li>
              <li>L&apos;envoyer à {GALAXUS_ACCOUNTING_EMAIL} depuis Gorgias, PDF joint (modèle G3b).</li>
              <li>Répondre au support Galaxus (modèle G3). Galaxus la déduit d&apos;un paiement suivant.</li>
            </ol>
          </div>
        ) : null}
      </section>

      <section className={`${cardCls} space-y-3`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Réponse à Galaxus</h2>
          <div className="flex gap-1" role="group" aria-label="Langue">
            {(["de", "fr"] as GalaxusLang[]).map((l) => (
              <button key={l} type="button" onClick={() => setLang(l)} aria-pressed={lang === l} className={btnCls(lang === l ? "primary" : "plain")}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <label className="block text-sm">
          <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Modèle (le même que dans Gorgias)</span>
          <select value={key} onChange={(e) => setKey(e.target.value)} className={fieldCls}>
            {TEMPLATE_KEYS.map((k) => (
              <option key={k} value={k}>
                SAV {k}. {templateTitle(k) ?? ""}
              </option>
            ))}
          </select>
        </label>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} className={`${fieldCls} font-mono`} aria-label="Texte de la réponse" />
        {left.length ? <Banner tone="amber">À compléter avant l&apos;envoi : {left.join(", ")}</Banner> : null}
        <CopyBox text={text} changed={text !== draft} onReset={() => setText(draft)} />
      </section>

      {ask ? (
        <AskModal
          order={file.galaxusOrderId}
          currency="CHF"
          draft={ask}
          onClose={() => setAsk(null)}
          onSent={(item, pushed) => {
            setAsk(null);
            onChanged({ ...file, requests: [item, ...file.requests] });
            setNotice(pushed ? { tone: "green", text: "Demande envoyée : Théo est prévenu. Sa réponse s'affichera ici." } : { tone: "amber", text: "Demande enregistrée, mais la notification n'est pas partie : prévenir Théo directement." });
          }}
        />
      ) : null}
    </div>
  );
}
