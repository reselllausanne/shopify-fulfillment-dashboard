"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addressOneLine, type AddressFields, type SavActionKind } from "@/lib/sav/actionRules";
import type { ActionPreview, SavActionRow } from "@/lib/sav/actions";
import type { GalaxusFile } from "@/lib/sav/galaxusFile";
import type { OrderFile } from "@/lib/sav/orderFile";
import { REPLY_LABELS, REPLY_USES_AMOUNT, draftReply, suggestedReply, type Lang, type ReplyKind } from "@/lib/sav/replies";
import type { SavRequestRow } from "@/lib/sav/requests";
import { REQUEST_DATE_UNKNOWN, quoteReturnFile, returnRequestDate, type SavReturnFile } from "@/lib/sav/returnFiles";
import { stageLabel, type ActionId, type Decision, type LineStage, type SavLine, type Verdict } from "@/lib/sav/rules";
import { ActionModal, type ActionTarget } from "../_components/ActionModal";
import { AskModal, type AskState } from "../_components/AskModal";
import { ExchangeModal } from "../_components/ExchangeModal";
import { Banner, Btn, Chip, RequestLine, WHO, btnCls, cardCls, fieldCls, fmtDay, fmtDayTime, fmtMoney, savApi } from "../_components/ui";
import { GalaxusCard } from "./GalaxusCard";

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

/**
 * Actions done on the order itself: the button always opens the preview (amounts, articles, message to the customer);
 * the confirmation works only when the server has the actions switched on, else it is done in the shop's admin.
 */
const DONE_IN_SHOP = new Set<ActionId>(["CANCEL", "GESTURE", "REFUND_SHIPPING", "ADDRESS_CHANGE"]);
const ACTION_BUTTON: Record<SavActionKind, string> = {
  CANCEL: "Annuler et rembourser",
  GESTURE: "Faire un geste",
  REFUND_SHIPPING: "Rembourser la livraison",
  ADDRESS_CHANGE: "Changer l'adresse",
  RETURN_REFUND: "Rembourser le retour",
  RETURN_REFUSE: "Refuser le retour",
};
const ACTION_DONE: Record<SavActionRow["mode"], string> = {
  CANCEL_ORDER: "Commande annulée",
  CANCEL_LINE: "Article annulé",
  REFUND_SHIPPING: "Livraison remboursée",
  GESTURE: "Geste commercial",
  ADDRESS_CHANGE: "Adresse modifiée",
  RETURN_CARD: "Retour remboursé sur la carte",
  RETURN_STORE_CREDIT: "Retour remboursé en avoir",
  RETURN_CREDIT_BONUS: "Bonus avoir du retour",
  RETURN_REFUSE: "Retour refusé, fermé sans remboursement",
};
/** A bonus attempt left « in progress » this long was cut short: the retry looks at the account before crediting. */
const BONUS_STALE_MS = 10 * 60_000;

/** The bonus of a store credit refund made from the file, by return file: its own journal row, or none yet. */
function bonusOf(actions: SavActionRow[], returnId: string | null): SavActionRow | null {
  return returnId ? (actions.find((a) => a.mode === "RETURN_CREDIT_BONUS" && a.returnId === returnId) ?? null) : null;
}
/** « Réessayer le bonus » applies: failed, cut short, or never started after the refund went through. */
function bonusToRetry(actions: SavActionRow[], a: SavActionRow): boolean {
  if (a.mode === "RETURN_CREDIT_BONUS") return a.status === "FAILED" || (a.status === "PENDING" && Date.now() - new Date(a.updatedAt).getTime() > BONUS_STALE_MS);
  return a.mode === "RETURN_STORE_CREDIT" && a.status === "DONE" && (a.bonusDue ?? 0) > 0 && !bonusOf(actions, a.returnId);
}
const RETURN_TONE: Record<string, "green" | "amber" | "red" | "slate" | "blue"> = {
  pending_receipt: "blue",
  failed: "red",
  inspecting: "amber",
  inspected: "amber",
  refunding: "amber",
  completed: "green",
  rejected: "slate",
  canceled: "slate",
  canceled_on_shopify: "red",
  closed_on_shopify: "red",
  declined_on_shopify: "red",
  missing_on_shopify: "red",
};
const CONDITION_WORD: Record<string, string> = { ok: "bon état", worn: "portée", damaged: "abîmée", wrong_item: "pas la paire vendue" };

/** The reply that goes with an action, once done: the same one is shown in the preview. Null: no prepared reply (a refusal is written by hand). */
function replyForAction(preview: ActionPreview, newAddress: AddressFields | null): { kind: ReplyKind; lineId: string | null; amount: string; address: string } | null {
  if (preview.mode === "RETURN_REFUSE") return null;
  if (preview.mode === "ADDRESS_CHANGE") return { kind: "ADDRESS_CHANGED", lineId: null, amount: "", address: newAddress ? addressOneLine(newAddress).split(", ").join("\n") : "" };
  if (preview.mode === "CANCEL_ORDER" || preview.mode === "CANCEL_LINE") return { kind: "CANCEL_CONFIRMED", lineId: preview.mode === "CANCEL_LINE" ? preview.lineId : null, amount: preview.amount > 0 ? preview.amount.toFixed(2) : "", address: "" };
  if (preview.mode === "RETURN_CARD") return { kind: "RETURN_REFUNDED", lineId: null, amount: preview.amount.toFixed(2), address: "" };
  if (preview.mode === "RETURN_STORE_CREDIT") return { kind: "RETURN_STORE_CREDIT", lineId: null, amount: preview.amount.toFixed(2), address: "" };
  return { kind: "REFUND_DONE", lineId: null, amount: preview.amount.toFixed(2), address: "" };
}

const askFromDecision = (d: Decision): AskState => ({ action: d.action, lineId: d.lineId, text: `${d.title}. ${d.reason}`, amount: null, urgent: d.action === "REBUY" });
const ACTION_STATUS: Record<SavActionRow["status"], { label: string; tone: "green" | "amber" | "red" }> = {
  DONE: { label: "Fait", tone: "green" },
  PENDING: { label: "En cours", tone: "amber" },
  FAILED: { label: "Pas abouti", tone: "red" },
};

const articleName = (title: string, size: string | null) => `${title}${size ? ` (${size})` : ""}`;
const lineName = (l: SavLine) => articleName(l.title, l.size);

/**
 * The Shopify return files of the order: what went back, at what paid price, and what the customer gets by the rule
 * of 2026-12-20 (card in full, store credit +10 CHF, EU in full). The button opens the preview of the refund; the server
 * recomputes everything and refuses until the parcel is received and checked.
 */
function ReturnFilesCard({ file, decidesAlone, onRefund, onRefuse, onExchange, onForceExchange, busyId }: { file: FileRow; decidesAlone: boolean; onRefund: (r: SavReturnFile) => void; onRefuse: (r: SavReturnFile) => void; onExchange: (r: SavReturnFile) => void; onForceExchange: (r: SavReturnFile) => void; busyId: string | null }) {
  const { order } = file;
  const country = order.shippingCountry ?? file.address?.countryCode ?? null;
  // The store credit refund made from the file and its bonus, credited apart.
  const bonusLine = (r: SavReturnFile): { text: string; tone: string } | null => {
    const refund = file.actions.find((a) => a.mode === "RETURN_STORE_CREDIT" && a.status === "DONE" && a.returnId === r.id && (a.bonusDue ?? 0) > 0) ?? null;
    if (!refund) return null;
    const bonus = bonusOf(file.actions, r.id);
    const amount = fmtMoney(refund.bonusDue ?? 0, refund.currency ?? order.currency);
    if (bonus?.status === "DONE") return { text: `Bonus de ${amount} crédité à part sur le compte d'avoir.`, tone: "text-emerald-700 dark:text-emerald-300" };
    if (bonus?.status === "PENDING" && !bonusToRetry(file.actions, bonus)) return { text: `Bonus de ${amount} en cours.`, tone: "text-amber-700 dark:text-amber-300" };
    return { text: `Bonus de ${amount} pas encore crédité : « Réessayer le bonus » plus bas, dans « Fait sur cette commande ».`, tone: "text-red-700 dark:text-red-300" };
  };
  return (
    <section className={`${cardCls} space-y-2`} id="retours">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Dossiers de retour</h2>
        <Link href="/ops/retours" className="text-sm underline" title="Réception et contrôle des colis retour : l'argent, lui, part d'ici">
          Suivi des colis retour
        </Link>
      </div>
      <ul className="space-y-2">
        {file.returns.map((r) => {
          const q = quoteReturnFile(r, { currency: order.currency, countryCode: country });
          const asked = returnRequestDate(r);
          const open = !["completed", "rejected", "canceled"].includes(r.localStatus) && !r.localStatus.endsWith("_on_shopify");
          const bonus = bonusLine(r);
          const ex = r.exchange;
          const exchangeWaiting = ex?.state === "waiting_return";
          // A plain return still open, one pair, no money back yet: it can become a size exchange (lib/sav/exchange.ts).
          const canExchange = open && !r.undeliverable && !ex && !r.refund && ["pending_receipt", "failed", "inspected"].includes(r.localStatus) && r.items.length === 1 && r.items[0].quantity === 1;
          // Several articles in one return: no direct switch to an exchange, she cancels it and opens it again.
          const several = r.items.length > 1 || r.items.some((i) => i.quantity > 1);
          const reopenToExchange = several && open && !r.undeliverable && !ex && !r.refund && ["pending_receipt", "failed"].includes(r.localStatus);
          const notOk = r.localStatus === "inspected" && r.inspection && r.inspection.condition !== "ok";
          return (
            <li key={r.id} className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
              <div className="flex flex-wrap items-center gap-2">
                <Chip tone={RETURN_TONE[r.localStatus] ?? "slate"}>{r.status}</Chip>
                <span className="font-medium text-slate-900 dark:text-slate-100">{r.name ?? "Retour"}</span>
                <Link href={`/ops/retours?retour=${encodeURIComponent(r.id)}`} className="text-xs underline">
                  Vérifier / remettre à plat
                </Link>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {asked.known && fmtDay(asked.at) !== fmtDay(r.createdAt) ? `demandé le ${fmtDay(asked.at)}, ` : ""}
                  ouvert le {fmtDay(r.createdAt)}
                  {r.label ? `, étiquette ${r.label}` : ""}
                </span>
              </div>
              <div className="mt-1 text-slate-800 dark:text-slate-100">
                {r.items.map((i) => `${i.quantity > 1 ? `${i.quantity} × ` : ""}${articleName(i.title, i.size)} ${fmtMoney(i.unitPrice * i.quantity, order.currency)}${i.priceFromOrder ? "" : " (prix catalogue)"}`).join(" · ")}
              </div>
              {r.reasonLabel || r.reasonCode ? <div className="text-xs text-slate-500 dark:text-slate-400">Motif : {r.reasonLabel || r.reasonCode}</div> : null}
              {r.inspection ? (
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Contrôle : {CONDITION_WORD[r.inspection.condition] ?? r.inspection.condition}
                  {r.inspection.note ? ` (${r.inspection.note})` : ""}
                </div>
              ) : null}
              {ex ? <div className={`mt-1 ${ex.state === "cancelled" ? "text-slate-500" : notOk && exchangeWaiting ? "text-red-700 dark:text-red-300" : "text-indigo-700 dark:text-indigo-300"}`}>{ex.word}</div> : null}
              {open && exchangeWaiting && !notOk ? null : open && r.undeliverable ? (
                <div className="mt-1 text-slate-700 dark:text-slate-200">
                  Colis revenu non livré : pas de retour Shopify derrière ce dossier. Remboursé en entier, sans frais, sur le moyen de paiement d&apos;origine : {fmtMoney(q.card.amount, order.currency)} (ou réexpédier depuis /scan).
                </div>
              ) : open ? (
                <div className="mt-1 text-slate-700 dark:text-slate-200">
                  {q.days === null
                    ? `Date de livraison inconnue : délai de ${q.windowDays} jours pas vérifiable${decidesAlone ? ", à toi de juger" : ", le remboursement passe par Théo"}. `
                    : `Livré le ${fmtDay(r.deliveredAt)}, retour ${asked.known ? "demandé" : "ouvert"} ${q.days} jour${q.days > 1 ? "s" : ""} après${q.withinWindow ? "" : ` : hors délai de ${q.windowDays} jours`}${asked.known ? "" : ` (${REQUEST_DATE_UNKNOWN})`}. `}
                  Sur la carte {fmtMoney(q.card.amount, order.currency)}
                  {q.eu ? " (UE, sans frais)" : q.card.feePercent > 0 ? ` (−${q.card.feePercent} %)` : " (sans frais)"} · en avoir {fmtMoney(q.storeCredit.amount, order.currency)}
                  {q.storeCredit.bonus > 0 ? ` (+${q.storeCredit.bonusPercent} %)` : ""}
                </div>
              ) : null}
              {reopenToExchange ? (
                <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Le client préfère un échange : « Vérifier / remettre à plat », « Annuler le retour », puis ouvrir un nouveau retour par choix (échange, remboursement). Il jette l&apos;ancienne étiquette.
                </div>
              ) : null}
              {r.refund ? (
                <div className="mt-1 text-emerald-700 dark:text-emerald-300">
                  Remboursé : {fmtMoney(r.refund.amount, order.currency)} {r.refund.method === "store_credit" ? "en avoir" : "sur le paiement d'origine"}.
                </div>
              ) : null}
              {bonus ? <div className={`mt-1 ${bonus.tone}`}>{bonus.text}</div> : null}
              {open ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {canExchange ? (
                    <Btn variant={r.localStatus === "inspected" ? "plain" : "primary"} disabled={busyId !== null} onClick={() => onExchange(r)}>
                      Changer en échange
                    </Btn>
                  ) : null}
                  {exchangeWaiting && notOk ? (
                    <Btn variant="primary" busy={busyId === `exchange:${r.id}`} disabled={busyId !== null} onClick={() => onForceExchange(r)}>
                      Échanger quand même
                    </Btn>
                  ) : null}
                  {exchangeWaiting && !notOk ? null : (
                  <Btn variant={r.localStatus === "inspected" && !exchangeWaiting ? "primary" : "plain"} onClick={() => onRefund(r)}>
                    {r.localStatus === "inspected" ? (r.undeliverable ? "Rembourser le colis revenu" : exchangeWaiting ? "Rembourser à la place (retenue possible)" : "Rembourser le retour") : "Voir le remboursement prévu"}
                  </Btn>
                  )}
                  {r.localStatus === "inspected" && !r.undeliverable ? (
                    <Btn variant="plain" onClick={() => onRefuse(r)}>
                      Refuser le retour
                    </Btn>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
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

function OrderCard({ file, actionsEnabled, decidesAlone, openReturnId, onChanged, onReload }: { file: FileRow; actionsEnabled: boolean; decidesAlone: boolean; openReturnId?: string | null; onChanged: (file: FileRow) => void; onReload: () => void }) {
  const { order, assessment } = file;
  const [topic, setTopic] = useState<Topic>("STATUS");
  const [reply, setReplyState] = useState<ReplyState>({ kind: assessment.late ? "DELAY_OFFER_CANCEL" : "STATUS", lineId: null, amount: "", address: "", seq: 0 });
  const setReply = (next: { kind: ReplyKind; lineId: string | null; amount?: string; address?: string }) => setReplyState((r) => ({ kind: next.kind, lineId: next.lineId, amount: next.amount ?? "", address: next.address ?? "", seq: r.seq + 1 }));
  const [ask, setAsk] = useState<AskState | null>(null);
  const [act, setAct] = useState<ActionTarget | null>(null);
  const [notice, setNotice] = useState<{ tone: "green" | "amber" | "red"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [exchangeFor, setExchangeFor] = useState<SavReturnFile | null>(null);

  // The pair came back not ok and the SAV gives the new size anyway: processed now, the buy follows.
  const forceExchange = async (r: SavReturnFile) => {
    if (!window.confirm(`Échanger quand même vers ${r.exchange?.sizes.join(", ") ?? "la nouvelle taille"} ? La paire revenue n'est pas en bon état ; la nouvelle taille part à l'achat.`)) return;
    setBusyId(`exchange:${r.id}`);
    try {
      const res = await savApi<{ message: string }>("/api/sav/exchange", { file: r.id, action: "release" });
      setNotice({ tone: "green", text: res.message });
      onReload();
    } catch (err) {
      setNotice({ tone: "red", text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const refundTarget = (r: SavReturnFile): ActionTarget => ({
    kind: "RETURN_REFUND",
    lineId: r.lineIds[0] ?? null,
    title: `${r.name ?? (r.undeliverable ? "Colis revenu" : "Retour")} : ${r.items.map((i) => `${i.quantity > 1 ? `${i.quantity} × ` : ""}${articleName(i.title, i.size)}`).join(", ")}`,
    returnId: r.id,
    method: r.undeliverable ? "CARD" : "STORE_CREDIT",
  });
  // Opened from a task (« Rembourser depuis la fiche »): the refund window of that file is already up.
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!openReturnId || openedFor.current === openReturnId) return;
    openedFor.current = openReturnId;
    const r = file.returns.find((x) => x.id === openReturnId);
    if (!r) return;
    if (r.localStatus === "inspected") setAct(refundTarget(r));
    else setNotice({ tone: "amber", text: `Dossier de retour ${r.name ?? ""} : ${r.status}. Le remboursement se fait ici une fois le colis reçu et contrôlé.` });
    document.getElementById("retours")?.scrollIntoView({ behavior: "smooth", block: "start" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openReturnId, file.returns]);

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

  // The bonus of a store credit refund that did not go through: asked again by its return file, never credited twice.
  const retryBonus = async (returnId: string) => {
    setBusyId(`bonus:${returnId}`);
    try {
      const res = await savApi<{ message: string; bonus: { status: string } }>("/api/sav/actions", { order: order.name, kind: "RETURN_REFUND", returnId, method: "STORE_CREDIT", retry: "BONUS" });
      // Bonus credited: the reply announces the whole store credit (the refund through the return plus the bonus).
      const refund = res.bonus.status === "DONE" ? file.actions.find((x) => x.mode === "RETURN_STORE_CREDIT" && x.status === "DONE" && x.returnId === returnId) : undefined;
      const total = refund ? Math.round(((refund.amount ?? 0) + (refund.bonusDue ?? 0)) * 100) / 100 : 0;
      setNotice({ tone: res.bonus.status === "DONE" ? "green" : "amber", text: total > 0 ? `${res.message} La réponse au client est prête plus bas.` : res.message });
      if (total > 0) setReply({ kind: "RETURN_STORE_CREDIT", lineId: null, amount: total.toFixed(2) });
      onReload();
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
            {file.returns.map((r) => `${r.status}, ouvert le ${fmtDay(r.createdAt)}`).join(" · ")}{" "}
            <a href="#retours" className="underline">
              Voir les dossiers
            </a>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {file.adminUrl ? (
            <a href={file.adminUrl} target="_blank" rel="noreferrer" className={btnCls()}>
              Ouvrir dans Shopify
            </a>
          ) : null}
          <Btn onClick={() => setAsk({ action: null, lineId: null, text: "", amount: null, urgent: false })}>Demander à Théo</Btn>
        </div>
      </section>

      {file.returns.length > 0 ? (
        <ReturnFilesCard
          decidesAlone={decidesAlone}
          file={file}
          onRefund={(r) => setAct(refundTarget(r))}
          onRefuse={(r) => setAct({ ...refundTarget(r), kind: "RETURN_REFUSE", method: null })}
          onExchange={(r) => setExchangeFor(r)}
          onForceExchange={(r) => void forceExchange(r)}
          busyId={busyId}
        />
      ) : null}

      {file.requests.length > 0 ? (
        <section className={`${cardCls} space-y-2`}>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Demandes à Théo sur cette commande</h2>
          {file.requests.map((r) => (
            <RequestLine key={r.id} item={r} currency={order.currency}>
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
                  {a.mode === "RETURN_STORE_CREDIT" && a.status === "DONE" && (a.bonusDue ?? 0) > 0 && !bonusOf(file.actions, a.returnId) ? (
                    <p className="mt-1 text-red-700 dark:text-red-300">Bonus de {fmtMoney(a.bonusDue ?? 0, a.currency ?? order.currency)} pas encore crédité.</p>
                  ) : null}
                  {a.returnId && bonusToRetry(file.actions, a) ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {actionsEnabled ? (
                        <Btn busy={busyId === `bonus:${a.returnId}`} disabled={busyId !== null} onClick={() => void retryBonus(a.returnId!)}>
                          Réessayer le bonus
                        </Btn>
                      ) : null}
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        {actionsEnabled ? "Jamais crédité deux fois : la fiche vérifie d'abord ce qui a déjà été fait." : "Actions désactivées sur le serveur : créditer le bonus dans Shopify."}
                      </span>
                    </div>
                  ) : null}
                  {lastAddressChange && a.previousAddress ? (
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
            // « Accord de Théo » cases: the SAV decides them herself (decision of 2026-12-17), unless Théo refused this very one.
            // Settled as possible for her (settledBySav): a refusal of Théo on this very case still holds; a gesture is another amount each time.
            const refused = req?.status === "REFUSED" && d.action !== "GESTURE";
            const allowed = (d.verdict === "OK" && !refused) || (d.verdict === "ASK" && (req?.status === "APPROVED" || (decidesAlone && req?.status !== "REFUSED")));
            return (
              <li key={`${d.action}:${d.lineId ?? "order"}`} className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <div className="flex flex-wrap items-center gap-2">
                  {d.verdict === "ASK" && req?.status === "APPROVED" ? (
                    <Chip tone="green">Accordé par Théo</Chip>
                  ) : d.verdict !== "NO" && refused ? (
                    <Chip tone="red">Refusé par Théo</Chip>
                  ) : d.verdict === "ASK" && decidesAlone ? (
                    <Chip tone="amber">À toi de décider</Chip>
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
                {req && (d.verdict === "ASK" || refused) ? (
                  <div className="mt-2">
                    <RequestLine item={req} currency={order.currency} />
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-2">
                  {d.verdict === "ASK" && !req ? (
                    <Btn variant={decidesAlone ? "plain" : "primary"} onClick={() => setAsk(askFromDecision(d))}>
                      {decidesAlone ? "Demander à Théo (si tu hésites)" : "Demander à Théo"}
                    </Btn>
                  ) : null}
                  {allowed && (d.action === "RETURN" || d.action === "WRONG_ITEM") ? (
                    <Link href={returnHref} className={btnCls("primary")}>
                      Ouvrir un retour
                    </Link>
                  ) : null}
                  {d.action === "RETURN" && d.verdict === "NO" && stageOf(d.lineId) === "SHIPPED" && file.returns.length > 0 ? (
                    <a href="#retours" className={btnCls()}>
                      Voir le dossier de retour
                    </a>
                  ) : null}
                  {allowed && DONE_IN_SHOP.has(d.action) ? (
                    <Btn
                      variant="primary"
                      onClick={() => setAct({ kind: d.action as SavActionKind, lineId: d.lineId, title: d.action === "GESTURE" ? d.reason : d.title, address: d.action === "ADDRESS_CHANGE" ? file.address : null })}
                    >
                      {ACTION_BUTTON[d.action as SavActionKind]}
                    </Btn>
                  ) : null}
                  {allowed && DONE_IN_SHOP.has(d.action) && !actionsEnabled && file.adminUrl ? (
                    <a href={file.adminUrl} target="_blank" rel="noreferrer" className={btnCls()}>
                      Le faire dans Shopify
                    </a>
                  ) : null}
                  <Btn onClick={() => prepare(d)}>Préparer la réponse</Btn>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <ReplyPanel key={reply.seq} file={file} kind={reply.kind} lineId={reply.lineId} initialAmount={reply.amount} initialAddress={reply.address} onKind={(kind) => setReplyState((r) => ({ ...r, kind }))} />

      {exchangeFor ? (
        <ExchangeModal
          fileId={exchangeFor.id}
          title={`${exchangeFor.name ?? "Retour"} : ${exchangeFor.items.map((i) => articleName(i.title, i.size)).join(", ")}`}
          onClose={() => setExchangeFor(null)}
          onDone={(message) => {
            setExchangeFor(null);
            setNotice({ tone: "green", text: message });
            onReload();
          }}
        />
      ) : null}

      {act ? (
        <ActionModal
          order={order.name}
          currency={order.currency}
          target={act}
          onClose={() => setAct(null)}
          onAsk={(draft) => {
            setAct(null);
            setAsk({ ...draft, urgent: false });
          }}
          customerMessage={(preview, newAddress) => {
            const r = replyForAction(preview, newAddress);
            return r ? draftReply({ kind: r.kind, lang: file.language, order, customerFirstName: file.customer.firstName, lineId: r.lineId, amount: r.amount ? Number(r.amount) : null, newAddress: r.address || null }) : null;
          }}
          onDone={(message, _action, preview, newAddress, partial) => {
            setAct(null);
            if (partial) {
              // The reply announces the bonus: it waits until the bonus is credited.
              setNotice({ tone: "amber", text: `${message} La réponse au client attend le bonus : « Réessayer le bonus » dans « Fait sur cette commande ».` });
            } else {
              const r = replyForAction(preview, newAddress);
              setNotice({ tone: "green", text: r ? `${message} La réponse au client est prête plus bas.` : `${message} Écrire la décision au client (pas de réponse préparée pour un refus).` });
              if (r) setReply(r);
            }
            onReload();
          }}
        />
      ) : null}

      {ask ? (
        <AskModal
          order={order.name}
          currency={order.currency}
          draft={ask}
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
  const [galaxus, setGalaxus] = useState<GalaxusFile[]>([]);
  const [actionsEnabled, setActionsEnabled] = useState(false);
  const [decidesAlone, setDecidesAlone] = useState(false);
  // "s:<Shopify id>" or "g:<Galaxus id>"; empty = the first one found.
  const [selected, setSelected] = useState("");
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
        const r = await savApi<{ files: FileRow[]; galaxus?: GalaxusFile[]; actionsEnabled: boolean; decidesAlone?: boolean }>(url);
        // A slower earlier search must not overwrite a newer one.
        if (call !== lastCall.current) return;
        setFiles(r.files ?? []);
        setGalaxus(r.galaxus ?? []);
        setActionsEnabled(r.actionsEnabled === true);
        setDecidesAlone(r.decidesAlone === true);
        if (!keepSelection) setSelected("");
        router.replace(`/sav/commande?q=${encodeURIComponent(text)}${need ? `&deadline=${encodeURIComponent(need)}` : ""}`, { scroll: false });
      } catch (err) {
        if (call !== lastCall.current) return;
        setFiles(null);
        setGalaxus([]);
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

  const choices = [...(files ?? []).map((f) => ({ id: `s:${f.shopifyOrderId}`, label: `${f.order.name} · ${fmtDay(f.order.createdAt)}` })), ...galaxus.map((g) => ({ id: `g:${g.id}`, label: `Galaxus ${g.galaxusOrderId} · ${fmtDay(g.orderedAt)}` }))];
  const current = choices.find((c) => c.id === selected)?.id ?? choices[0]?.id ?? "";
  const file = current.startsWith("s:") ? ((files ?? []).find((f) => `s:${f.shopifyOrderId}` === current) ?? null) : null;
  const gFile = current.startsWith("g:") ? (galaxus.find((g) => `g:${g.id}` === current) ?? null) : null;

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Fiche commande</h1>
        <p className="text-sm text-slate-600 dark:text-slate-300">Numéro de commande (Shopify ou Galaxus) ou e-mail du client : où en est chaque article, ce qui peut être fait, et la réponse à envoyer.</p>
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
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="#8101, 214108517 (Galaxus) ou client@exemple.ch" className={fieldCls} autoFocus />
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
      {files && choices.length === 0 ? (
        <Banner tone="amber">Aucune commande trouvée. Vérifier le numéro (4 chiffres après le # pour le site, 9 chiffres pour Galaxus) ou l&apos;e-mail utilisé à l&apos;achat.</Banner>
      ) : null}

      {choices.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Commandes trouvées">
          <span className="text-sm text-slate-600 dark:text-slate-300">{choices.length} commandes :</span>
          {choices.map((c) => (
            <button key={c.id} type="button" onClick={() => setSelected(c.id)} aria-pressed={current === c.id} className={btnCls(current === c.id ? "primary" : "plain")}>
              {c.label}
            </button>
          ))}
        </div>
      ) : null}

      {gFile ? <GalaxusCard key={gFile.id} file={gFile} onReload={() => void search(q, deadline, true)} onChanged={(next) => setGalaxus((all) => all.map((g) => (g.id === next.id ? next : g)))} /> : null}

      {file ? <OrderCard key={file.shopifyOrderId} file={file} actionsEnabled={actionsEnabled} decidesAlone={decidesAlone} openReturnId={params.get("retour")} onReload={() => void search(q, deadline, true)} onChanged={(next) => setFiles((all) => (all ? all.map((f) => (f.shopifyOrderId === next.shopifyOrderId ? next : f)) : all))} /> : null}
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
