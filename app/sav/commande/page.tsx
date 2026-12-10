"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addressOneLine, type AddressFields, type SavActionKind } from "@/lib/sav/actionRules";
import type { SavActionRow } from "@/lib/sav/actions";
import type { OrderFile } from "@/lib/sav/orderFile";
import { REPLY_LABELS, REPLY_USES_AMOUNT, draftReply, suggestedReply, type Lang, type ReplyKind } from "@/lib/sav/replies";
import type { SavRequestRow } from "@/lib/sav/requests";
import { stageLabel, type ActionId, type Decision, type LineStage, type SavLine, type Verdict } from "@/lib/sav/rules";
import { ActionModal, type ActionTarget } from "../_components/ActionModal";
import { Banner, Btn, Chip, RequestLine, WHO, btnCls, cardCls, fieldCls, fmtDay, fmtDayTime, fmtMoney, savApi } from "../_components/ui";

type FileRow = OrderFile & { requests: SavRequestRow[]; actions: SavActionRow[] };

type Topic = "STATUS" | "CANCEL" | "RETURN" | "ADDRESS" | "PROBLEM" | "MONEY";
const TOPICS: { id: Topic; label: string; actions: ActionId[] }[] = [
  { id: "STATUS", label: "Où est ma commande ?", actions: [] },
  { id: "CANCEL", label: "Annuler", actions: ["REBUY", "CANCEL"] },
  { id: "RETURN", label: "Retourner un article", actions: ["RETURN"] },
  { id: "ADDRESS", label: "Changer l'adresse", actions: ["ADDRESS_CHANGE"] },
  { id: "PROBLEM", label: "Colis ou article à problème", actions: ["LOST_PARCEL", "WRONG_ITEM", "REBUY"] },
  { id: "MONEY", label: "Geste, remboursement", actions: ["GESTURE", "REFUND_SHIPPING"] },
];

const VERDICT: Record<Verdict, { label: string; tone: "green" | "amber" | "slate" }> = {
  OK: { label: "Possible", tone: "green" },
  ASK: { label: "Accord de Théo", tone: "amber" },
  NO: { label: "Pas possible", tone: "slate" },
};

const STAGE_TONE: Record<LineStage, "green" | "amber" | "red" | "slate" | "blue"> = {
  NOT_BOUGHT: "amber",
  BOUGHT: "blue",
  ARRIVED: "blue",
  IN_STOCK: "blue",
  SHIPPED: "green",
  SUPPLIER_CANCELLED: "red",
  REMOVED: "slate",
};

const PAYMENT: Record<string, string> = {
  PAID: "Payée",
  PARTIALLY_REFUNDED: "Remboursée en partie",
  REFUNDED: "Remboursée",
  PENDING: "Paiement en attente",
  AUTHORIZED: "Paiement autorisé, pas encaissé",
  PARTIALLY_PAID: "Payée en partie",
  VOIDED: "Paiement annulé",
  EXPIRED: "Paiement expiré",
};

/** Actions done on the order itself: by button when switched on, else in the shop's admin. */
const DONE_IN_SHOP = new Set<ActionId>(["CANCEL", "GESTURE", "REFUND_SHIPPING", "ADDRESS_CHANGE"]);
const ACTION_BUTTON: Record<SavActionKind, string> = {
  CANCEL: "Annuler et rembourser",
  GESTURE: "Faire un geste",
  REFUND_SHIPPING: "Rembourser la livraison",
  ADDRESS_CHANGE: "Changer l'adresse",
};
const ACTION_DONE: Record<SavActionRow["mode"], string> = {
  CANCEL_ORDER: "Commande annulée",
  CANCEL_LINE: "Article annulé",
  REFUND_SHIPPING: "Livraison remboursée",
  GESTURE: "Geste commercial",
  ADDRESS_CHANGE: "Adresse modifiée",
};
const ACTION_STATUS: Record<SavActionRow["status"], { label: string; tone: "green" | "amber" | "red" }> = {
  DONE: { label: "Fait", tone: "green" },
  PENDING: { label: "En cours", tone: "amber" },
  FAILED: { label: "Pas abouti", tone: "red" },
};

const lineName = (l: SavLine) => `${l.title}${l.size ? ` (${l.size})` : ""}`;

function AskModal({ order, currency, decision, amount, onClose, onSent }: { order: string; currency: string; decision: Decision | null; amount: number | null; onClose: () => void; onSent: (item: SavRequestRow, pushed: boolean) => void }) {
  const [text, setText] = useState(amount !== null ? `Geste commercial de ${fmtMoney(amount, currency)} : ` : decision ? `${decision.title}. ${decision.reason}` : "");
  const [urgent, setUrgent] = useState(decision?.action === "REBUY");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await savApi<{ item: SavRequestRow; pushed: boolean }>("/api/sav/requests", { order, lineId: decision?.lineId ?? null, action: decision?.action ?? null, text, amount, urgent });
      onSent(r.item, r.pushed);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" onClick={onClose}>
      <div className={`${cardCls} w-full max-w-lg space-y-3`} role="dialog" aria-modal="true" aria-label="Demander à Théo" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Demander à Théo, commande {order}</h2>
        <p className="text-sm text-slate-600 dark:text-slate-300">
          La question reste visible jusqu&apos;à sa réponse ; la réponse s&apos;affiche sur cette fiche.
          {amount !== null ? ` L'accord vaudra pour ${fmtMoney(amount, currency)} au plus.` : ""}
        </p>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className={fieldCls} autoFocus aria-label="Question" />
        <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
          <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
          Urgent (le client attend une réponse aujourd&apos;hui)
        </label>
        {error ? <Banner tone="red">{error}</Banner> : null}
        <div className="flex justify-end gap-2">
          <Btn onClick={onClose}>Fermer</Btn>
          <Btn variant="primary" busy={busy} disabled={text.trim().length < 5} onClick={() => void send()}>
            Envoyer à Théo
          </Btn>
        </div>
      </div>
    </div>
  );
}

function ReplyPanel({ file, kind, lineId, initialAmount, initialAddress, onKind }: { file: FileRow; kind: ReplyKind; lineId: string | null; initialAmount: string; initialAddress: string; onKind: (k: ReplyKind) => void }) {
  const [lang, setLang] = useState<Lang>(file.language);
  const [amount, setAmount] = useState(initialAmount);
  const [address, setAddress] = useState(initialAddress);
  const [text, setText] = useState("");
  const [copied, setCopied] = useState(false);

  const parsedAmount = amount.trim() === "" ? null : Number(amount.replace(",", "."));
  const amountBad = parsedAmount !== null && (!Number.isFinite(parsedAmount) || parsedAmount < 0);
  const draft = useMemo(
    () =>
      draftReply({
        kind,
        lang,
        order: file.order,
        customerFirstName: file.customer.firstName,
        lineId,
        amount: amountBad ? null : parsedAmount,
        newAddress: address.trim() || null,
      }),
    [kind, lang, file, lineId, parsedAmount, amountBad, address]
  );
  // A new draft replaces what is in the box: the box is a copy to adjust before sending.
  useEffect(() => {
    setText(draft);
    setCopied(false);
  }, [draft]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
      window.prompt("Copier le texte :", text);
    }
  };

  return (
    <section className={`${cardCls} space-y-3`} id="reponse">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Réponse au client</h2>
        <div className="flex gap-1" role="group" aria-label="Langue">
          {(["fr", "de", "en"] as Lang[]).map((l) => (
            <button key={l} type="button" onClick={() => setLang(l)} aria-pressed={lang === l} className={btnCls(lang === l ? "primary" : "plain")}>
              {l.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Modèle</span>
          <select value={kind} onChange={(e) => onKind(e.target.value as ReplyKind)} className={fieldCls}>
            {(Object.keys(REPLY_LABELS) as ReplyKind[]).map((k) => (
              <option key={k} value={k}>
                {REPLY_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        {REPLY_USES_AMOUNT.has(kind) ? (
          <label className="text-sm">
            <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Montant remboursé ({file.order.currency}), vide = montant de la ligne</span>
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className={fieldCls} aria-invalid={amountBad} />
          </label>
        ) : null}
        {kind === "ADDRESS_CHANGED" ? (
          <label className="text-sm">
            <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Nouvelle adresse, en entier</span>
            <textarea value={address} onChange={(e) => setAddress(e.target.value)} rows={2} className={fieldCls} />
          </label>
        ) : null}
      </div>
      {amountBad ? <Banner tone="red">Montant illisible : écrire un nombre, par exemple 20 ou 149.90.</Banner> : null}
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={12} className={`${fieldCls} font-mono`} aria-label="Texte de la réponse" />
      <div className="flex flex-wrap items-center gap-2">
        <Btn variant="primary" onClick={() => void copy()}>
          Copier le texte
        </Btn>
        <Btn onClick={() => setText(draft)} disabled={text === draft}>
          Revenir au modèle
        </Btn>
        {copied ? <span className="text-sm text-emerald-700 dark:text-emerald-300">Copié. À relire avant l&apos;envoi.</span> : null}
      </div>
    </section>
  );
}

type ReplyState = { kind: ReplyKind; lineId: string | null; amount: string; address: string; seq: number };

function OrderCard({ file, actionsEnabled, onChanged, onReload }: { file: FileRow; actionsEnabled: boolean; onChanged: (file: FileRow) => void; onReload: () => void }) {
  const { order, assessment } = file;
  const [topic, setTopic] = useState<Topic>("STATUS");
  const [reply, setReplyState] = useState<ReplyState>({ kind: assessment.late ? "DELAY_OFFER_CANCEL" : "STATUS", lineId: null, amount: "", address: "", seq: 0 });
  const setReply = (next: { kind: ReplyKind; lineId: string | null; amount?: string; address?: string }) => setReplyState((r) => ({ kind: next.kind, lineId: next.lineId, amount: next.amount ?? "", address: next.address ?? "", seq: r.seq + 1 }));
  const [ask, setAsk] = useState<{ decision: Decision | null; amount: number | null } | null>(null);
  const [act, setAct] = useState<ActionTarget | null>(null);
  const [notice, setNotice] = useState<{ tone: "green" | "amber" | "red"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const stageOf = (lineId: string | null) => order.lines.find((l) => l.id === lineId)?.stage ?? null;
  const requestFor = (d: Decision) => file.requests.find((r) => r.action === d.action && (r.lineId ?? null) === (d.lineId ?? null) && r.status !== "WITHDRAWN") ?? null;
  const returnHref = `/ops/retours/nouveau?numero=${encodeURIComponent(order.name.replace(/^#/, ""))}`;
  const paid = order.totalPaid - order.totalRefunded;

  const shown = useMemo(() => {
    const t = TOPICS.find((x) => x.id === topic)!;
    if (topic === "STATUS") return assessment.decisions.filter((d) => d.action === "REBUY" || (d.action === "LOST_PARCEL" && d.verdict !== "NO"));
    return assessment.decisions.filter((d) => t.actions.includes(d.action));
  }, [topic, assessment]);

  const prepare = (d: Decision) => {
    setReply({ kind: suggestedReply(d, stageOf(d.lineId)), lineId: d.lineId });
    document.getElementById("reponse")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const withdraw = async (r: SavRequestRow) => {
    setBusyId(r.id);
    try {
      const res = await savApi<{ item: SavRequestRow }>(`/api/sav/requests/${r.id}`, { action: "withdraw" });
      onChanged({ ...file, requests: file.requests.map((x) => (x.id === r.id ? res.item : x)) });
      setNotice({ tone: "green", text: "Demande retirée." });
    } catch (err) {
      setNotice({ tone: "red", text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className={`${cardCls} space-y-3`}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Commande {order.name}</h2>
          <span className="text-sm text-slate-500 dark:text-slate-400">du {fmtDay(order.createdAt)}</span>
          {order.cancelledAt ? <Chip tone="red">Annulée le {fmtDay(order.cancelledAt)}</Chip> : null}
          <Chip tone={order.financialStatus === "PAID" ? "green" : "slate"}>{PAYMENT[order.financialStatus] ?? order.financialStatus}</Chip>
          {assessment.late ? <Chip tone="red">En retard</Chip> : null}
          {order.express ? <Chip tone="amber">Express</Chip> : null}
        </div>
        <div className="grid gap-3 text-sm sm:grid-cols-3">
          <div>
            <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Client</div>
            <div className="text-slate-900 dark:text-slate-100">{[file.customer.firstName, file.customer.lastName].filter(Boolean).join(" ") || "Nom inconnu"}</div>
            <div className="break-all text-slate-600 dark:text-slate-300">{file.customer.email ?? "Pas d'e-mail"}</div>
          </div>
          <div>
            <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Livraison</div>
            <div className="text-slate-900 dark:text-slate-100">{file.shippingAddress ?? "Pas d'adresse"}</div>
            <div className="text-slate-600 dark:text-slate-300">{file.shippingTitle ?? ""}</div>
          </div>
          <div>
            <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Montants</div>
            <div className="text-slate-900 dark:text-slate-100">Payé {fmtMoney(order.totalPaid, order.currency)}</div>
            <div className="text-slate-600 dark:text-slate-300">
              {order.totalRefunded > 0 ? `Remboursé ${fmtMoney(order.totalRefunded, order.currency)}, reste ${fmtMoney(paid, order.currency)}` : "Aucun remboursement"}
              {order.shippingPaid > 0 ? ` · livraison ${fmtMoney(order.shippingPaid, order.currency)}` : ""}
            </div>
          </div>
        </div>

        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-700 dark:border-slate-700">
          {order.lines.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 font-medium text-slate-900 dark:text-slate-100">
                {l.quantity > 1 ? `${l.quantity} × ` : ""}
                {lineName(l)}
              </span>
              <span className="text-slate-600 dark:text-slate-300">{fmtMoney(l.unitPrice * l.quantity, order.currency)}</span>
              <Chip tone={STAGE_TONE[l.stage]}>{stageLabel(l.stage)}</Chip>
              <span className="w-full text-xs text-slate-500 dark:text-slate-400">
                {l.stage === "SHIPPED" ? (
                  <>
                    Parti le {fmtDay(l.shippedAt) || "date inconnue"}
                    {l.trackingNumber ? (
                      <>
                        {" · suivi "}
                        {l.trackingUrl ? (
                          <a href={l.trackingUrl} target="_blank" rel="noreferrer" className="underline">
                            {l.trackingNumber}
                          </a>
                        ) : (
                          l.trackingNumber
                        )}
                      </>
                    ) : (
                      " · pas de numéro de suivi"
                    )}
                    {l.deliveredAt ? ` · livraison (ou estimation) le ${fmtDay(l.deliveredAt)}` : ""}
                  </>
                ) : l.etaEnd && (l.stage === "BOUGHT" || l.stage === "ARRIVED") ? (
                  `Arrivée chez nous estimée d'ici le ${fmtDay(l.etaEnd)}`
                ) : null}
                {l.returnStatus ? ` · retour ${l.returnStatus}` : ""}
              </span>
            </li>
          ))}
          {order.lines.length === 0 ? <li className="px-3 py-2 text-sm text-slate-500">Aucun article sur cette commande.</li> : null}
          {file.services.map((s) => (
            <li key={s.title} className="flex items-center gap-3 px-3 py-2 text-sm text-slate-600 dark:text-slate-300">
              <span className="flex-1">{s.title} (service, rien à expédier)</span>
              <span>{fmtMoney(s.amount, order.currency)}</span>
            </li>
          ))}
        </ul>

        {file.refunds.length > 0 ? (
          <div className="text-sm text-slate-700 dark:text-slate-200">
            <span className="font-medium">Remboursements faits : </span>
            {file.refunds.map((r) => `${fmtMoney(r.amount, order.currency)} le ${fmtDay(r.at)}${r.note ? ` (${r.note})` : ""}`).join(" · ")}
          </div>
        ) : null}
        {file.returns.length > 0 ? (
          <div className="text-sm text-slate-700 dark:text-slate-200">
            <span className="font-medium">Retours : </span>
            {file.returns.map((r) => `${r.status}, ouvert le ${fmtDay(r.createdAt)}${r.label ? `, étiquette ${r.label}` : ""}`).join(" · ")}{" "}
            <Link href="/ops/retours" className="underline">
              Voir le suivi
            </Link>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {file.adminUrl ? (
            <a href={file.adminUrl} target="_blank" rel="noreferrer" className={btnCls()}>
              Ouvrir dans Shopify
            </a>
          ) : null}
          <Btn onClick={() => setAsk({ decision: null, amount: null })}>Demander à Théo</Btn>
        </div>
      </section>

      {file.requests.length > 0 ? (
        <section className={`${cardCls} space-y-2`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Demandes à Théo sur cette commande</h2>
          {file.requests.map((r) => (
            <RequestLine key={r.id} item={r}>
              {r.status === "OPEN" ? (
                <Btn busy={busyId === r.id} onClick={() => void withdraw(r)}>
                  Retirer la demande
                </Btn>
              ) : null}
            </RequestLine>
          ))}
        </section>
      ) : null}

      {file.actions.length > 0 ? (
        <section className={`${cardCls} space-y-2`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Fait sur cette commande depuis la fiche</h2>
          <ul className="space-y-2">
            {file.actions.map((a, i) => {
              const lastAddressChange = a.mode === "ADDRESS_CHANGE" && a.status === "DONE" && file.actions.findIndex((x) => x.mode === "ADDRESS_CHANGE" && x.status === "DONE") === i;
              return (
                <li key={a.id} className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
                  <div className="flex flex-wrap items-center gap-2">
                    <Chip tone={ACTION_STATUS[a.status].tone}>{ACTION_STATUS[a.status].label}</Chip>
                    <span className="font-medium text-slate-900 dark:text-slate-100">{ACTION_DONE[a.mode]}</span>
                    {a.amount !== null && a.amount > 0 ? <span className="text-slate-700 dark:text-slate-200">{fmtMoney(a.amount, a.currency ?? order.currency)}</span> : null}
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {WHO[a.by] ?? a.by}, {fmtDayTime(a.createdAt)}
                    </span>
                  </div>
                  {a.note ? <p className="mt-1 text-slate-600 dark:text-slate-300">{a.note}</p> : null}
                  {a.status === "FAILED" && a.error ? <p className="mt-1 text-red-700 dark:text-red-300">{a.error}</p> : null}
                  {lastAddressChange && a.previousAddress && actionsEnabled ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="text-xs text-slate-500 dark:text-slate-400">Avant : {addressOneLine(a.previousAddress)}</span>
                      <Btn onClick={() => setAct({ kind: "ADDRESS_CHANGE", lineId: null, title: "Remettre l'adresse d'avant", address: a.previousAddress })}>Remettre l&apos;ancienne adresse</Btn>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {notice ? <Banner tone={notice.tone}>{notice.text}</Banner> : null}

      <section className={`${cardCls} space-y-3`}>
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Que demande le client ?</h2>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Demande du client">
          {TOPICS.map((t) => (
            <button key={t.id} type="button" onClick={() => setTopic(t.id)} aria-pressed={topic === t.id} className={btnCls(topic === t.id ? "primary" : "plain")}>
              {t.label}
            </button>
          ))}
        </div>

        {topic === "STATUS" ? (
          <div className="space-y-2">
            <Banner tone={assessment.late ? "red" : "slate"}>{assessment.headline}</Banner>
            <div className="flex flex-wrap gap-2">
              <Btn
                variant="primary"
                onClick={() => {
                  setReply({ kind: assessment.late ? "DELAY_OFFER_CANCEL" : "STATUS", lineId: null });
                  document.getElementById("reponse")?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              >
                {assessment.late ? "Préparer la réponse : excuses et proposition d'annulation" : "Préparer la réponse : où en est la commande"}
              </Btn>
            </div>
          </div>
        ) : null}

        {shown.length === 0 && topic !== "STATUS" ? (
          <Banner>{order.cancelledAt ? "La commande est annulée : il n'y a plus rien à faire dessus, sauf donner au client le montant et la date du remboursement." : "Rien à faire de ce côté pour cette commande."}</Banner>
        ) : null}

        <ul className="space-y-3">
          {shown.map((d) => {
            const req = requestFor(d);
            const allowed = d.verdict === "OK" || (d.verdict === "ASK" && req?.status === "APPROVED");
            return (
              <li key={`${d.action}:${d.lineId ?? "order"}`} className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <div className="flex flex-wrap items-center gap-2">
                  {d.verdict === "ASK" && req?.status === "APPROVED" ? (
                    <Chip tone="green">Accordé par Théo</Chip>
                  ) : d.verdict === "ASK" && req?.status === "REFUSED" ? (
                    <Chip tone="red">Refusé par Théo</Chip>
                  ) : (
                    <Chip tone={VERDICT[d.verdict].tone}>{VERDICT[d.verdict].label}</Chip>
                  )}
                  <span className="font-medium text-slate-900 dark:text-slate-100">{d.title}</span>
                  {d.amount !== null && d.verdict !== "NO" ? <span className="text-sm text-slate-600 dark:text-slate-300">{fmtMoney(d.amount, order.currency)}</span> : null}
                </div>
                <p className="mt-1 text-sm text-slate-700 dark:text-slate-200">{d.reason}</p>
                {d.steps.length > 0 ? (
                  <ol className="mt-2 list-decimal space-y-0.5 pl-5 text-sm text-slate-700 dark:text-slate-200">
                    {d.steps.map((s) => (
                      <li key={s}>{s}</li>
                    ))}
                  </ol>
                ) : null}
                {req && d.verdict === "ASK" ? (
                  <div className="mt-2">
                    <RequestLine item={req} />
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-2">
                  {d.verdict === "ASK" && !req ? (
                    <Btn variant="primary" onClick={() => setAsk({ decision: d, amount: null })}>
                      Demander à Théo
                    </Btn>
                  ) : null}
                  {allowed && (d.action === "RETURN" || d.action === "WRONG_ITEM") ? (
                    <Link href={returnHref} className={btnCls("primary")}>
                      Ouvrir un retour
                    </Link>
                  ) : null}
                  {allowed && DONE_IN_SHOP.has(d.action) && actionsEnabled ? (
                    <Btn
                      variant="primary"
                      onClick={() => setAct({ kind: d.action as SavActionKind, lineId: d.lineId, title: d.action === "GESTURE" ? d.reason : d.title, address: d.action === "ADDRESS_CHANGE" ? file.address : null })}
                    >
                      {ACTION_BUTTON[d.action as SavActionKind]}
                    </Btn>
                  ) : null}
                  {allowed && DONE_IN_SHOP.has(d.action) && !actionsEnabled && file.adminUrl ? (
                    <a href={file.adminUrl} target="_blank" rel="noreferrer" className={btnCls("primary")}>
                      Le faire dans Shopify
                    </a>
                  ) : null}
                  {allowed && DONE_IN_SHOP.has(d.action) && !actionsEnabled && d.action !== "ADDRESS_CHANGE" ? (
                    <Btn onClick={() => setAct({ kind: d.action as SavActionKind, lineId: d.lineId, title: d.action === "GESTURE" ? d.reason : d.title })}>Voir le montant calculé</Btn>
                  ) : null}
                  <Btn onClick={() => prepare(d)}>Préparer la réponse</Btn>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <ReplyPanel key={reply.seq} file={file} kind={reply.kind} lineId={reply.lineId} initialAmount={reply.amount} initialAddress={reply.address} onKind={(kind) => setReplyState((r) => ({ ...r, kind }))} />

      {act ? (
        <ActionModal
          order={order.name}
          currency={order.currency}
          target={act}
          onClose={() => setAct(null)}
          onAsk={(amount) => {
            setAct(null);
            setAsk({ decision: assessment.decisions.find((d) => d.action === "GESTURE") ?? null, amount });
          }}
          onDone={(message, action, preview, newAddress) => {
            setAct(null);
            setNotice({ tone: "green", text: `${message} La réponse au client est prête plus bas.` });
            if (preview.mode === "ADDRESS_CHANGE") setReply({ kind: "ADDRESS_CHANGED", lineId: null, address: newAddress ? addressOneLine(newAddress).split(", ").join("\n") : "" });
            else if (preview.mode === "CANCEL_ORDER" || preview.mode === "CANCEL_LINE") setReply({ kind: "CANCEL_CONFIRMED", lineId: preview.mode === "CANCEL_LINE" ? action.lineId : null, amount: preview.amount > 0 ? preview.amount.toFixed(2) : "" });
            else setReply({ kind: "REFUND_DONE", lineId: null, amount: preview.amount.toFixed(2) });
            onReload();
          }}
        />
      ) : null}

      {ask ? (
        <AskModal
          order={order.name}
          currency={order.currency}
          decision={ask.decision}
          amount={ask.amount}
          onClose={() => setAsk(null)}
          onSent={(item, pushed) => {
            setAsk(null);
            onChanged({ ...file, requests: [item, ...file.requests] });
            setNotice(
              pushed
                ? { tone: "green", text: "Demande envoyée : Théo est prévenu. Sa réponse s'affichera ici." }
                : { tone: "amber", text: "Demande enregistrée, mais la notification n'est pas partie : prévenir aussi Théo directement si c'est urgent." }
            );
          }}
        />
      ) : null}
    </div>
  );
}

function OrderDesk() {
  const router = useRouter();
  const params = useSearchParams();
  const [q, setQ] = useState(params.get("q") ?? "");
  const [deadline, setDeadline] = useState(params.get("deadline") ?? "");
  const [files, setFiles] = useState<FileRow[] | null>(null);
  const [actionsEnabled, setActionsEnabled] = useState(false);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastCall = useRef(0);

  const search = useCallback(
    async (query: string, need: string, keepSelection = false) => {
      const text = query.trim();
      if (!text) return;
      const call = ++lastCall.current;
      setBusy(true);
      setError(null);
      try {
        const url = `/api/sav/order?q=${encodeURIComponent(text)}${need ? `&deadline=${encodeURIComponent(need)}` : ""}`;
        const r = await savApi<{ files: FileRow[]; actionsEnabled: boolean }>(url);
        // A slower earlier search must not overwrite a newer one.
        if (call !== lastCall.current) return;
        setFiles(r.files);
        setActionsEnabled(r.actionsEnabled === true);
        if (!keepSelection) setSelected(0);
        router.replace(`/sav/commande?q=${encodeURIComponent(text)}${need ? `&deadline=${encodeURIComponent(need)}` : ""}`, { scroll: false });
      } catch (err) {
        if (call !== lastCall.current) return;
        setFiles(null);
        setError((err as Error).message);
      } finally {
        if (call === lastCall.current) setBusy(false);
      }
    },
    [router]
  );

  const first = useRef(true);
  useEffect(() => {
    if (!first.current) return;
    first.current = false;
    if (q.trim()) void search(q, deadline);
    // Only on arrival, with what the link carried.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const file = files?.[selected] ?? null;

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Fiche commande</h1>
        <p className="text-sm text-slate-600 dark:text-slate-300">Numéro de commande ou e-mail du client : où en est chaque article, ce qui peut être fait, et la réponse à envoyer.</p>
      </div>
      <form
        className={`${cardCls} flex flex-wrap items-end gap-3`}
        onSubmit={(e) => {
          e.preventDefault();
          void search(q, deadline);
        }}
      >
        <label className="min-w-[14rem] flex-1 text-sm">
          <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Commande ou e-mail</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="#8101 ou client@exemple.ch" className={fieldCls} autoFocus />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Le client en a besoin pour le (facultatif)</span>
          <input type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} className={fieldCls} />
        </label>
        <Btn type="submit" variant="primary" busy={busy} disabled={!q.trim()}>
          Chercher
        </Btn>
      </form>

      {error ? <Banner tone="red">{error}</Banner> : null}
      {files && files.length === 0 ? <Banner tone="amber">Aucune commande trouvée. Vérifier le numéro (4 chiffres après le #) ou l&apos;e-mail utilisé à l&apos;achat.</Banner> : null}

      {files && files.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Commandes du client">
          <span className="text-sm text-slate-600 dark:text-slate-300">{files.length} commandes :</span>
          {files.map((f, i) => (
            <button key={f.shopifyOrderId} type="button" onClick={() => setSelected(i)} aria-pressed={selected === i} className={btnCls(selected === i ? "primary" : "plain")}>
              {f.order.name} · {fmtDay(f.order.createdAt)}
            </button>
          ))}
        </div>
      ) : null}

      {file ? <OrderCard key={file.shopifyOrderId} file={file} actionsEnabled={actionsEnabled} onReload={() => void search(q, deadline, true)} onChanged={(next) => setFiles((all) => (all ? all.map((f) => (f.shopifyOrderId === next.shopifyOrderId ? next : f)) : all))} /> : null}
    </div>
  );
}

export default function SavOrderPage() {
  return (
    <Suspense fallback={<div className="p-4 text-sm text-slate-500">Chargement…</div>}>
      <OrderDesk />
    </Suspense>
  );
}
