"use client";

import Link from "next/link";
import { useState } from "react";
import { TRACKING_STOP_DAYS, businessDaysSince, silentSince } from "@/lib/lostParcel/stuck";
import { inspectionWords, type LostParcelFacts, type SavTaskRow } from "@/lib/sav/tasks";
import { Btn, Chip, WHO, btnCls, fieldCls, fmtDay, fmtDayTime, savApi } from "./ui";

export const CHANNEL_WORD: Record<string, string> = { SHOPIFY: "Shopify", GALAXUS: "Galaxus", GALAXUS_DIRECT: "Galaxus direct", GALAXUS_WAREHOUSE: "Galaxus entrepôt", DECATHLON: "Decathlon" };
const QC_WORD: Record<string, string> = { PENDING: "contrôle à faire", QUARANTINE: "quarantaine", PASSED: "contrôlée" };

/**
 * Where the order can be looked at: the order file for Shopify and Galaxus (by its number), the channel's page otherwise.
 * A Shopify return file given: the sheet opens on that file's refund window (the only door to a refund).
 */
export function orderHref(channel: string | null | undefined, orderName: string, returnFileId?: string | null): string | null {
  const ch = String(channel ?? "").toUpperCase();
  if (!channel || ch.startsWith("SHOPIFY")) return `/sav/commande?q=${encodeURIComponent(orderName)}${returnFileId ? `&retour=${encodeURIComponent(returnFileId)}` : ""}`;
  if (ch.startsWith("GALAXUS") && /^#?\d{7,12}$/.test(orderName.trim())) return `/sav/commande?q=${encodeURIComponent(orderName.trim().replace(/^#/, ""))}`;
  if (ch === "GALAXUS_DIRECT") return "/galaxus/direct-delivery";
  if (ch === "GALAXUS") return "/galaxus/warehouse";
  if (ch === "GALAXUS_WAREHOUSE") return "/galaxus/warehouse";
  if (ch === "DECATHLON") return "/decathlon/orders";
  return null;
}

export const orderLinkWord = (channel: string | null | undefined, toRefund = false) => (channel && !String(channel).toUpperCase().startsWith("SHOPIFY") ? "Voir les commandes du canal" : toRefund ? "Rembourser depuis la fiche" : "Fiche commande");

/** The amounts a return task carries, in one line: what the card and the store credit would give by the rule. */
export function refundQuoteWords(q: NonNullable<NonNullable<SavTaskRow["details"]>["refundQuote"]>): string {
  const money = (n: number) => `${n.toFixed(2)} ${q.currency}`;
  const card = `${money(q.card)} sur la carte${q.fullRefund ? " (intégral, sans frais)" : ""}`;
  return q.storeCredit === null ? `Règle : ${card}.` : `Règle : ${card}, ou ${money(q.storeCredit)} en avoir.`;
}

const workingDays = (n: number) => `${n} jour${n > 1 ? "s" : ""} ouvré${n > 1 ? "s" : ""}`;

/** A stuck parcel: where to follow it, since when it is silent, what the carrier last said. */
function ParcelFacts({ parcel }: { parcel: LostParcelFacts }) {
  const days = businessDaysSince(silentSince(parcel.lastScanAt, parcel.shippedAt), new Date());
  const status = parcel.carrierStatusText ?? parcel.carrierStatus;
  return (
    <ul className="mt-1 space-y-0.5 text-slate-700 dark:text-slate-300">
      <li>
        Suivi {parcel.carrier} :{" "}
        <a href={parcel.trackingUrl} target="_blank" rel="noreferrer" className="font-mono underline underline-offset-2">
          {parcel.trackingNumber}
        </a>
      </li>
      <li>
        Parti le {fmtDay(parcel.shippedAt)}. Dernier scan : {parcel.lastScanAt ? fmtDayTime(parcel.lastScanAt) : "aucun depuis le départ"}
        {parcel.lastScanText ? ` (${parcel.lastScanText})` : ""}.
      </li>
      {parcel.movedAt ? (
        <li className="text-emerald-700 dark:text-emerald-300">Nouveau scan après l&apos;alerte ({fmtDayTime(parcel.movedAt)}){status ? ` : ${status}` : ""}. Vérifier puis fermer.</li>
      ) : (
        <li>
          Sans nouveau scan depuis {workingDays(days)} (week-ends et fériés vaudois exclus){status ? `. Statut La Poste : ${status}` : ""}.
        </li>
      )}
      {parcel.trackingStoppedAt ? (
        <li className="text-amber-700 dark:text-amber-300">
          Suivi arrêté après {TRACKING_STOP_DAYS} jours sans nouvelle (le {fmtDay(parcel.trackingStoppedAt)}) : La Poste n&apos;est plus interrogée d&apos;ici, la tâche reste ouverte.
        </li>
      ) : null}
      <li className="text-xs text-slate-500 dark:text-slate-400">Suivi lu le {fmtDayTime(parcel.checkedAt)}. Aucun mail n&apos;est envoyé au client d&apos;ici.</li>
    </ul>
  );
}

/**
 * One task of customer service, with its decision line. Shared by the task list and the day screen: the decision
 * is written once, here, and sent to `POST /api/sav/tasks/{id}`.
 */
export function TaskItem({ item, gorgiasUrl, onChanged, onError }: { item: SavTaskRow; gorgiasUrl?: string | null; onChanged: (item: SavTaskRow) => void; onError: (message: string) => void }) {
  const [decision, setDecision] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const d = item.details;
  const act = async (action: "done" | "dismiss" | "reopen") => {
    setBusy(action);
    try {
      const r = await savApi<{ item: SavTaskRow }>(`/api/sav/tasks/${item.id}`, { action, decision: decision.trim() || null });
      setDecision("");
      onChanged(r.item);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const shopifyReturn = (item.kind === "RETURN_DECISION" || item.kind === "PARCEL_RETURNED") && Boolean(item.marketplaceReturnId) && (!item.channel || item.channel.toUpperCase().startsWith("SHOPIFY"));
  const href = orderHref(item.channel, item.orderName, shopifyReturn && item.status === "OPEN" ? item.marketplaceReturnId : null);
  const parcel = item.kind === "LOST_PARCEL" ? (d?.parcel ?? null) : null;
  const back = item.kind === "PARCEL_RETURNED" ? (d?.parcelReturn ?? null) : null;
  const facts: string[] = [];
  if (back) {
    facts.push(`Parti le ${fmtDay(back.shippedAt)}, retour vers nous annoncé par La Poste le ${fmtDay(back.returnedAt)}${back.carrierStatusText ? ` (${back.carrierStatusText})` : ""}.`);
    facts.push(`À faire : ${back.guidance}`);
  }
  if (d?.stockWord) facts.push(`Paire : ${d.stockWord}.`);
  if (d?.inspection) facts.push(`Vu au comptoir retours : ${inspectionWords(d.inspection)}${d.pairsSeen && d.pairsSeen > 1 ? ` (${d.pairsSeen} paires de ce retour)` : ""}.`);
  else if (d?.qcState && d.seenBy === "WAREHOUSE") facts.push(`Contrôle : ${QC_WORD[d.qcState] ?? d.qcState}${d.condition && d.condition !== "UNKNOWN" ? `, état ${d.condition.toLowerCase()}` : ""}${d.boxCondition && d.boxCondition !== "UNKNOWN" ? `, boîte ${d.boxCondition.toLowerCase()}` : ""}.`);
  if (item.kind === "RETURN_DECISION" && item.channel && !item.channel.toUpperCase().startsWith("SHOPIFY")) facts.push(`Le remboursement se fait sur le portail ${CHANNEL_WORD[item.channel] ?? item.channel} ; écrire ici ce qui a été fait.`);
  else if (item.kind === "RETURN_DECISION" && item.marketplaceReturnId) facts.push("Rembourser (ou refuser) depuis la fiche commande : cette tâche se ferme alors toute seule.");
  if (d?.refundQuote && item.status === "OPEN") facts.push(refundQuoteWords(d.refundQuote));
  if (d?.returnRef) facts.push(`Référence du retour : ${d.returnRef}.`);
  if (d?.note && d.qcState !== "QUARANTINE") facts.push(`Note de l'entrepôt : ${d.note}`);
  if (d?.soldChf) facts.push(`Vendue ${d.soldChf.toFixed(2)} CHF.`);
  if (d?.labelCode) facts.push(`Étiquette ${d.labelCode}.`);
  return (
    <li id={`task-${item.id}`} className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={item.status === "OPEN" ? "amber" : item.status === "DONE" ? "green" : "slate"}>{item.status === "OPEN" ? "À décider" : item.status === "DONE" ? "Décidée" : "Sans suite"}</Chip>
        {item.channel ? <Chip>{CHANNEL_WORD[item.channel] ?? item.channel}</Chip> : null}
        {item.kind === "LOST_PARCEL" ? (
          <Chip tone={parcel?.movedAt ? "green" : "red"}>{parcel?.movedAt ? "Colis reparti" : "Colis bloqué"}</Chip>
        ) : item.kind === "PARCEL_RETURNED" ? (
          <Chip tone="red">Colis revenu</Chip>
        ) : (
          <Chip>{d?.seenBy === "WAREHOUSE" ? "Scannée à l'entrepôt" : "Notée dans le carnet"}</Chip>
        )}
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {WHO[item.createdBy] ?? item.createdBy}, {fmtDayTime(item.createdAt)}
        </span>
      </div>
      <p className="mt-1 font-medium text-slate-900 dark:text-slate-100">{item.title}</p>
      {parcel ? <ParcelFacts parcel={parcel} /> : null}
      {facts.length ? (
        <ul className="mt-1 space-y-0.5 text-slate-700 dark:text-slate-300">
          {facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      ) : null}
      {item.status !== "OPEN" ? (
        <p className="mt-1 whitespace-pre-wrap text-slate-600 dark:text-slate-300">
          <span className="font-medium">{WHO[item.decidedBy ?? ""] ?? item.decidedBy ?? "Décision"}</span>, {fmtDayTime(item.decidedAt)}
          {item.decision ? ` : ${item.decision}` : ""}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {parcel || back ? (
          <a href={(parcel ?? back)!.trackingUrl} target="_blank" rel="noreferrer" className={btnCls()}>
            Suivi La Poste
          </a>
        ) : null}
        {href ? (
          <Link href={href} className={btnCls(shopifyReturn && item.status === "OPEN" ? "primary" : undefined)}>
            {orderLinkWord(item.channel, shopifyReturn && item.status === "OPEN")}
          </Link>
        ) : null}
        {gorgiasUrl ? (
          // The customer's ticket on the app's Gorgias page (/sav/gorgias?ticket=…): read and answer without leaving.
          <Link href={gorgiasUrl} className={btnCls()}>
            Ticket Gorgias
          </Link>
        ) : null}
        {item.status === "OPEN" ? (
          <>
            <input
              value={decision}
              onChange={(e) => setDecision(e.target.value)}
              placeholder={parcel ? "Décision : enquête ouverte à La Poste, client prévenu, renvoi, remboursement…" : "Décision : remboursé 189.00 CHF sur la carte, échange, refusé car portée…"}
              className={`${fieldCls} sm:flex-1`}
              aria-label={`Décision pour ${item.orderName}`}
            />
            <Btn variant="primary" busy={busy === "done"} disabled={busy !== null || decision.trim().length === 0} onClick={() => void act("done")}>
              Décision prise
            </Btn>
            <Btn busy={busy === "dismiss"} disabled={busy !== null} onClick={() => void act("dismiss")}>
              Sans suite
            </Btn>
          </>
        ) : (
          <Btn busy={busy === "reopen"} disabled={busy !== null} onClick={() => void act("reopen")}>
            Rouvrir
          </Btn>
        )}
      </div>
    </li>
  );
}
