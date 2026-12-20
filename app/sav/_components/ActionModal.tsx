"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { EMPTY_ADDRESS, returnFileKey, returnRefundAction, type AddressFields, type ReturnRefundMethod, type SavActionKind } from "@/lib/sav/actionRules";
import type { ActionPreview, ReturnBonusOutcome, SavActionRow } from "@/lib/sav/actions";
import { Banner, Btn, btnCls, cardCls, fieldCls, fmtMoney, savApi } from "./ui";

export type ActionTarget = {
  kind: SavActionKind;
  lineId: string | null;
  /** Shown in the title. */
  title: string;
  amount?: number | null;
  address?: AddressFields | null;
  /** Return refund: the return file, and the choice shown first. */
  returnId?: string | null;
  method?: ReturnRefundMethod | null;
};

/** A question for the owner, prepared from the window (amount above the ceiling, return that needs his agreement). */
export type AskDraft = { action: string; lineId: string | null; amount: number | null; text: string };

const TITLES: Record<SavActionKind, string> = {
  CANCEL: "Annuler et rembourser",
  GESTURE: "Geste commercial",
  REFUND_SHIPPING: "Rembourser la livraison",
  ADDRESS_CHANGE: "Changer l'adresse de livraison",
  RETURN_REFUND: "Rembourser le retour",
  RETURN_REFUSE: "Refuser le retour",
};

/** Shown at the confirmation step while SAV_ACTIONS_ENABLED is off (the server refuses anyway). */
export const ACTIONS_OFF_TEXT = "Actions désactivées sur le serveur";

const ADDRESS_ROWS: { key: keyof AddressFields; label: string; half?: boolean }[] = [
  { key: "firstName", label: "Prénom", half: true },
  { key: "lastName", label: "Nom", half: true },
  { key: "company", label: "Entreprise, c/o (facultatif)" },
  { key: "address1", label: "Rue et numéro" },
  { key: "address2", label: "Complément (facultatif)" },
  { key: "zip", label: "Code postal", half: true },
  { key: "city", label: "Localité", half: true },
  { key: "countryCode", label: "Pays (2 lettres)", half: true },
  { key: "phone", label: "Téléphone (facultatif)", half: true },
];

const newOpKey = () => `sav-${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

/**
 * One SAV action, in two steps: what will happen (computed by the server and the shop: amounts, articles, what the
 * customer receives), then the confirmation. The same key is sent on every retry from this window, so a second click
 * cannot refund twice. With the buttons switched off on the server, the preview still opens and the confirmation step
 * says so. A store credit refund whose bonus did not go through stays open on what was done, with « Réessayer le
 * bonus » (the server credits it once, whatever the clicks).
 */
export function ActionModal({
  order,
  currency,
  target,
  onClose,
  onDone,
  onAsk,
  customerMessage,
}: {
  order: string;
  currency: string;
  target: ActionTarget;
  onClose: () => void;
  /** partial: the refund is done but its bonus is not credited yet (the reply to the customer waits for it). */
  onDone: (message: string, action: SavActionRow, preview: ActionPreview, newAddress: AddressFields | null, partial?: boolean) => void;
  /** Needs the owner's agreement: ask him from here. */
  onAsk: (draft: AskDraft) => void;
  /** The reply the customer will get once it is done, to read in the preview. */
  customerMessage?: (preview: ActionPreview, newAddress: AddressFields | null) => string | null;
}) {
  const opKey = useRef(newOpKey());
  const [amount, setAmount] = useState(target.amount ? String(target.amount) : "");
  const [address, setAddress] = useState<AddressFields>(target.address ?? EMPTY_ADDRESS);
  const [method, setMethod] = useState<ReturnRefundMethod>(target.method ?? "STORE_CREDIT");
  // Théo's own amount on a return refund (the server says whether he may type one; once seen, the box stays).
  const [ownAmount, setOwnAmount] = useState("");
  const [canTypeAmount, setCanTypeAmount] = useState(false);
  const [note, setNote] = useState("");
  const [notifyCustomer, setNotifyCustomer] = useState(true);
  const [preview, setPreview] = useState<ActionPreview | null>(null);
  // Both return choices stay readable while the other one is computed: the quote does not depend on the choice,
  // nor does the amount Théo agreed to (it caps both).
  const [lastQuote, setLastQuote] = useState<ActionPreview["returnQuote"]>(null);
  const [lastCap, setLastCap] = useState<number | null>(null);
  // Return refund that needs Théo to confirm the amount: what is proposed to him (null: the amount of the preview).
  const [askAmount, setAskAmount] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Store credit refund done, bonus not credited: what was done, and the retry.
  const [partial, setPartial] = useState<{ message: string; action: SavActionRow; preview: ActionPreview; bonus: ReturnBonusOutcome } | null>(null);
  const call = useRef(0);

  const needsInput = target.kind === "GESTURE" || target.kind === "ADDRESS_CHANGE";
  const isReturn = target.kind === "RETURN_REFUND";
  const isRefuse = target.kind === "RETURN_REFUSE";
  const parsedAmount = amount.trim() === "" ? null : Number(amount.replace(",", "."));
  const amountOk = parsedAmount !== null && Number.isFinite(parsedAmount) && parsedAmount > 0;
  const parsedOwn = ownAmount.trim() === "" ? null : Number(ownAmount.replace(",", "."));
  const ownOk = parsedOwn === null || (Number.isFinite(parsedOwn) && parsedOwn > 0);

  const body = useCallback(
    () => ({
      order,
      kind: target.kind,
      lineId: target.lineId,
      amount: target.kind === "GESTURE" ? parsedAmount : isReturn && ownOk ? parsedOwn : null,
      address: target.kind === "ADDRESS_CHANGE" ? address : null,
      returnId: isReturn || isRefuse ? (target.returnId ?? null) : null,
      method: isReturn ? method : null,
    }),
    [order, target, parsedAmount, address, isReturn, isRefuse, method, parsedOwn, ownOk]
  );

  const load = useCallback(async () => {
    const mine = ++call.current;
    setLoading(true);
    setError(null);
    try {
      const r = await savApi<{ preview: ActionPreview }>("/api/sav/actions/preview", body());
      if (mine === call.current) {
        setPreview(r.preview);
        if (r.preview.amountEditable) setCanTypeAmount(true);
        if (r.preview.returnQuote) {
          setLastQuote(r.preview.returnQuote);
          setLastCap(r.preview.authorization.ok ? (r.preview.authorization.maxAmount ?? null) : null);
        }
      }
    } catch (err) {
      if (mine === call.current) {
        setPreview(null);
        setError((err as Error).message);
      }
    } finally {
      if (mine === call.current) setLoading(false);
    }
  }, [body]);

  // Nothing to type (cancel, delivery, return): the preview comes at once, and again when the return choice changes.
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (needsInput) return;
    const key = isReturn ? method : "once";
    if (shownFor.current === key) return;
    shownFor.current = key;
    void load();
  }, [needsInput, isReturn, method, load]);

  // What was previewed no longer matches what is typed.
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    call.current += 1;
    setPreview(null);
    setError(null);
  };

  const reasonMissing = isRefuse && note.trim().length === 0;
  const confirm = async () => {
    if (!preview || !preview.enabled || partial || reasonMissing) return;
    setBusy(true);
    setError(null);
    try {
      const r = await savApi<{ message: string; action: SavActionRow; bonus?: ReturnBonusOutcome | null }>("/api/sav/actions", { ...body(), opKey: opKey.current, notifyCustomer, note: note.trim() || null, expectedAmount: preview.amount });
      if (r.bonus && r.bonus.status !== "DONE") setPartial({ message: r.message, action: r.action, preview, bonus: r.bonus });
      else onDone(r.message, r.action, preview, target.kind === "ADDRESS_CHANGE" ? address : null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The refund stays done: only the bonus is asked again, by its return file (the server never credits it twice).
  const retryBonus = async () => {
    if (!partial) return;
    setBusy(true);
    setError(null);
    try {
      const r = await savApi<{ message: string; bonus: ReturnBonusOutcome }>("/api/sav/actions", { ...body(), retry: "BONUS" });
      if (r.bonus.status === "DONE") onDone(r.message, partial.action, partial.preview, null);
      else setPartial({ ...partial, message: r.message, bonus: r.bonus });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const close = () => (partial ? onDone(partial.message, partial.action, partial.preview, null, true) : onClose());

  const allowed = preview?.authorization.ok === true;
  const refused = preview && !preview.authorization.ok ? preview.authorization.reason : null;
  const money = preview && preview.amount > 0;
  const confirmLabel = !preview
    ? "Confirmer"
    : preview.mode === "ADDRESS_CHANGE"
      ? "Enregistrer la nouvelle adresse"
      : preview.mode === "CANCEL_ORDER"
        ? money
          ? `Annuler la commande et rembourser ${fmtMoney(preview.amount, currency)}`
          : "Annuler la commande"
        : preview.mode === "CANCEL_LINE"
          ? money
            ? `Annuler l'article et rembourser ${fmtMoney(preview.amount, currency)}`
            : "Annuler l'article"
          : preview.mode === "RETURN_CARD"
            ? `Rembourser ${fmtMoney(preview.amount, currency)} sur la carte`
            : preview.mode === "RETURN_STORE_CREDIT"
              ? `Créer un avoir de ${fmtMoney(preview.amount, currency)}`
              : preview.mode === "RETURN_REFUSE"
                ? "Refuser le retour (fermer sans rembourser)"
                : `Rembourser ${fmtMoney(preview.amount, currency)}`;
  const quote = preview?.returnQuote ?? lastQuote;
  const draft = preview && customerMessage ? customerMessage(preview, target.kind === "ADDRESS_CHANGE" ? address : null) : null;
  // What Théo is asked from a refused return refund: his agreement, or his agreement on an amount (worn pair, price unknown).
  const askKind = isReturn && preview && !preview.authorization.ok ? (preview.authorization.ask ?? null) : null;
  const proposed = askKind !== "AMOUNT" || !preview ? null : askAmount === null ? preview.amount : askAmount.trim() === "" ? null : Number(askAmount.replace(",", "."));
  // Never above what the rule gives: Théo's amount can only take something off.
  const proposedOk = proposed !== null && Number.isFinite(proposed) && proposed > 0 && preview !== null && proposed <= preview.amount + 0.005;
  const askable = refused && (target.kind === "GESTURE" ? amountOk : askKind !== null);

  const ask = () => {
    if (!preview) return;
    if (target.kind === "GESTURE" && parsedAmount !== null) {
      onAsk({ action: "GESTURE", lineId: null, amount: parsedAmount, text: `Geste commercial de ${fmtMoney(parsedAmount, currency)} : ` });
      return;
    }
    if (askKind === "AMOUNT" && !proposedOk) return;
    const asked = askKind === "AMOUNT" ? proposed : null;
    const shown = asked ?? preview.amount;
    const how = preview.mode === "RETURN_CARD" ? `${fmtMoney(shown, currency)} sur la carte` : `avoir de ${fmtMoney(shown, currency)}`;
    // The agreement names this return file and this choice: it opens them only, never another return of the order,
    // nor the card for an agreement given on store credit.
    onAsk({ action: returnRefundAction(preview.method), lineId: preview.returnId ? returnFileKey(preview.returnId) : preview.lineId, amount: asked, text: `Rembourser le retour (${how}) malgré : ${refused ?? ""}` });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto bg-black/40 p-4 sm:items-center" onClick={busy ? undefined : close}>
      <div className={`${cardCls} w-full max-w-xl space-y-3`} role="dialog" aria-modal="true" aria-label={TITLES[target.kind]} onClick={(e) => e.stopPropagation()}>
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {TITLES[target.kind]}, commande {order}
          </h2>
          {target.title ? <p className="text-sm text-slate-600 dark:text-slate-300">{target.title}</p> : null}
        </div>

        {target.kind === "GESTURE" ? (
          <label className="block text-sm">
            <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Montant du geste ({currency})</span>
            <input value={amount} onChange={(e) => edit(setAmount)(e.target.value)} inputMode="decimal" className={fieldCls} autoFocus aria-invalid={amount.trim() !== "" && !amountOk} />
          </label>
        ) : null}

        {target.kind === "ADDRESS_CHANGE" ? (
          <div className="grid grid-cols-2 gap-2">
            {ADDRESS_ROWS.map((row) => (
              <label key={row.key} className={`block text-sm ${row.half ? "" : "col-span-2"}`}>
                <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">{row.label}</span>
                <input value={address[row.key]} onChange={(e) => edit(setAddress)({ ...address, [row.key]: e.target.value })} className={fieldCls} />
              </label>
            ))}
          </div>
        ) : null}

        {isReturn ? (
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-600 dark:text-slate-300">Ce que le client a choisi</div>
            <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="Remboursement du retour">
              {(["CARD", "STORE_CREDIT"] as ReturnRefundMethod[]).map((m) => {
                const option = quote ? (m === "CARD" ? quote.card : quote.storeCredit) : null;
                const capped = option !== null && lastCap !== null && lastCap < option.amount;
                const detail = !quote
                  ? ""
                  : capped
                    ? `montant confirmé par Théo (règle : ${fmtMoney(option.amount, currency)})`
                    : m === "CARD"
                      ? quote.eu
                        ? "UE : intégral, sans frais"
                        : quote.card.feePercent > 0
                          ? `−${quote.card.feePercent} % de frais (${fmtMoney(quote.card.fee, currency)})`
                          : "intégral, sans frais"
                      : quote.storeCredit.bonus > 0
                        ? `+${quote.storeCredit.bonusPercent} % de bonus (${fmtMoney(quote.storeCredit.bonus, currency)})`
                        : "sans bonus";
                return (
                  <button
                    key={m}
                    type="button"
                    disabled={busy || partial !== null}
                    aria-pressed={method === m}
                    onClick={() => {
                      if (m === method) return;
                      setAskAmount(null);
                      edit(setMethod)(m);
                    }}
                    className={`${btnCls(method === m ? "primary" : "plain")} flex-col items-start text-left`}
                  >
                    <span>{m === "CARD" ? "Sur la carte (paiement d'origine)" : "En avoir boutique"}</span>
                    <span className="text-xs font-normal opacity-80">{option ? `${fmtMoney(capped ? lastCap : option.amount, currency)} · ${detail}` : "…"}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {isReturn && canTypeAmount ? (
          // Théo only: his amount replaces the rule's (a deduction on a worn pair, a price the order does not give).
          <div className="flex flex-wrap items-end gap-2">
            <label className="block flex-1 text-sm">
              <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">Montant à rembourser ({currency}) : vide = montant de la règle</span>
              <input
                value={ownAmount}
                onChange={(e) => edit(setOwnAmount)(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && ownOk) void load();
                }}
                inputMode="decimal"
                className={fieldCls}
                aria-invalid={!ownOk}
                disabled={busy || partial !== null}
              />
            </label>
            {!preview ? (
              <Btn variant="primary" busy={loading} disabled={!ownOk} onClick={() => void load()}>
                Recalculer
              </Btn>
            ) : null}
          </div>
        ) : null}

        {needsInput && !preview ? (
          <Btn variant="primary" busy={loading} disabled={target.kind === "GESTURE" && !amountOk} onClick={() => void load()}>
            Voir ce qui sera fait
          </Btn>
        ) : null}
        {!needsInput && loading ? <p className="text-sm text-slate-500">Calcul en cours…</p> : null}

        {preview ? (
          <div className="space-y-2">
            {preview.items.length > 0 ? (
              <div className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
                <div className="text-xs font-medium text-slate-500 dark:text-slate-400">{preview.mode === "ADDRESS_CHANGE" ? "Part à la nouvelle adresse" : "Articles concernés"}</div>
                <ul className="mt-1 space-y-0.5">
                  {preview.items.map((it, i) => (
                    <li key={`${it.label}-${i}`} className="flex gap-2 text-slate-800 dark:text-slate-100">
                      <span className="flex-1">
                        {it.quantity > 1 ? `${it.quantity} × ` : ""}
                        {it.label}
                      </span>
                      <span className="tabular-nums text-slate-600 dark:text-slate-300">{fmtMoney(it.amount, currency)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <ul className="list-disc space-y-1 pl-5 text-sm text-slate-800 dark:text-slate-100">
              {preview.summary.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
            {preview.mode === "RETURN_STORE_CREDIT" && preview.methods.length > 0 ? (
              // Two movements in the shop: the refund through the return, then the bonus credited apart.
              <ul className="space-y-0.5 text-sm text-slate-800 dark:text-slate-100">
                {preview.methods.map((m) => (
                  <li key={m.label} className="tabular-nums">
                    {m.label} : {fmtMoney(m.amount, currency)}
                  </li>
                ))}
              </ul>
            ) : preview.methods.length > 0 ? (
              <p className="text-sm text-slate-600 dark:text-slate-300">Remboursé sur : {preview.methods.map((m) => `${m.label} ${fmtMoney(m.amount, currency)}`).join(" · ")}</p>
            ) : null}
            <p className="text-sm text-slate-600 dark:text-slate-300">Client : {preview.customerNotice}</p>
            {draft ? (
              <details className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
                <summary className="cursor-pointer text-slate-700 dark:text-slate-200">Message au client, prêt après l&apos;action (à relire avant l&apos;envoi)</summary>
                <p className="mt-2 whitespace-pre-wrap text-slate-800 dark:text-slate-100">{draft}</p>
              </details>
            ) : null}
            {refused ? <Banner tone="amber">{refused}</Banner> : null}
            {askKind === "AMOUNT" ? (
              <label className="block text-sm">
                <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
                  Montant à faire confirmer par Théo ({currency}, {fmtMoney(preview.amount, currency)} au plus)
                </span>
                <input value={askAmount ?? preview.amount.toFixed(2)} onChange={(e) => setAskAmount(e.target.value)} inputMode="decimal" className={fieldCls} aria-invalid={!proposedOk} />
              </label>
            ) : null}
            {askable ? (
              <Btn variant="primary" disabled={askKind === "AMOUNT" && !proposedOk} onClick={ask}>
                {target.kind === "GESTURE" && parsedAmount !== null
                  ? `Demander à Théo pour ${fmtMoney(parsedAmount, currency)}`
                  : askKind === "AMOUNT" && proposedOk && proposed !== null
                    ? `Demander à Théo pour ${fmtMoney(proposed, currency)}`
                    : "Demander à Théo"}
              </Btn>
            ) : null}
            {allowed && preview.enabled && !partial ? (
              <>
                {preview.mode !== "ADDRESS_CHANGE" && !isReturn && !isRefuse ? (
                  <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
                    <input type="checkbox" checked={notifyCustomer} onChange={(e) => setNotifyCustomer(e.target.checked)} />
                    Envoyer au client l&apos;e-mail automatique de la boutique
                  </label>
                ) : null}
                <label className="block text-sm">
                  <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">{isRefuse ? "Raison du refus (obligatoire : écrite sur le dossier et dans la tâche SAV)" : "Note interne (facultatif)"}</span>
                  <input value={note} onChange={(e) => setNote(e.target.value)} className={fieldCls} aria-invalid={reasonMissing} placeholder={isRefuse ? "Paire portée, semelle marquée ; client prévenu…" : undefined} autoFocus={isRefuse} />
                </label>
              </>
            ) : null}
            {allowed && !preview.enabled ? (
              <Banner tone="blue">
                <span className="font-semibold">{ACTIONS_OFF_TEXT}.</span> Rien n&apos;est fait d&apos;ici tant que Théo ne les a pas activées (SAV_ACTIONS_ENABLED) : lui écrire, avec ces montants.
              </Banner>
            ) : null}
          </div>
        ) : null}

        {partial ? (
          <div className="space-y-2">
            <Banner tone="amber">
              {partial.message}
              <span className="mt-1 block text-xs">La réponse au client n&apos;annonce pas le bonus tant qu&apos;il n&apos;est pas crédité.</span>
            </Banner>
            <div className="flex flex-wrap items-center gap-2">
              <Btn busy={busy} onClick={() => void retryBonus()}>
                Réessayer le bonus ({fmtMoney(partial.bonus.amount, currency)})
              </Btn>
              <span className="text-xs text-slate-500 dark:text-slate-400">Jamais crédité deux fois : la fiche vérifie d&apos;abord ce qui a déjà été fait.</span>
            </div>
          </div>
        ) : null}

        {error ? <Banner tone="red">{error}</Banner> : null}

        <div className="flex flex-wrap justify-end gap-2">
          <Btn onClick={close} disabled={busy}>
            {partial ? "Fermer" : "Fermer sans rien faire"}
          </Btn>
          {preview && allowed && !partial ? (
            <Btn variant={preview.reversible ? "primary" : "danger"} busy={busy} disabled={!preview.enabled || loading || reasonMissing} onClick={() => void confirm()}>
              {confirmLabel}
            </Btn>
          ) : null}
        </div>
      </div>
    </div>
  );
}
