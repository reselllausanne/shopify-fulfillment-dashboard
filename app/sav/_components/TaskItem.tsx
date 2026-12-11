"use client";

import Link from "next/link";
import { useState } from "react";
import type { SavTaskRow } from "@/lib/sav/tasks";
import { Btn, Chip, WHO, btnCls, fieldCls, fmtDayTime, savApi } from "./ui";

export const CHANNEL_WORD: Record<string, string> = { SHOPIFY: "Shopify", GALAXUS_DIRECT: "Galaxus direct", GALAXUS_WAREHOUSE: "Galaxus entrepôt", DECATHLON: "Decathlon" };
const QC_WORD: Record<string, string> = { PENDING: "contrôle à faire", QUARANTINE: "quarantaine", PASSED: "contrôlée" };

/** Where the order can be looked at: the order file for Shopify, the channel's page otherwise. */
export function orderHref(channel: string | null | undefined, orderName: string): string | null {
  const ch = String(channel ?? "").toUpperCase();
  if (!channel || ch.startsWith("SHOPIFY")) return `/sav/commande?q=${encodeURIComponent(orderName)}`;
  if (ch === "GALAXUS_DIRECT") return "/galaxus/direct-delivery";
  if (ch === "GALAXUS_WAREHOUSE") return "/galaxus/warehouse";
  if (ch === "DECATHLON") return "/decathlon/orders";
  return null;
}

export const orderLinkWord = (channel: string | null | undefined) => (channel && !String(channel).toUpperCase().startsWith("SHOPIFY") ? "Voir les commandes du canal" : "Fiche commande");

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
  const href = orderHref(item.channel, item.orderName);
  const facts: string[] = [];
  if (d?.stockWord) facts.push(`Paire : ${d.stockWord}.`);
  if (d?.qcState && d.seenBy === "WAREHOUSE") facts.push(`Contrôle : ${QC_WORD[d.qcState] ?? d.qcState}${d.condition && d.condition !== "UNKNOWN" ? `, état ${d.condition.toLowerCase()}` : ""}${d.boxCondition && d.boxCondition !== "UNKNOWN" ? `, boîte ${d.boxCondition.toLowerCase()}` : ""}.`);
  if (d?.returnRef) facts.push(`Référence du retour : ${d.returnRef}.`);
  if (d?.note && d.qcState !== "QUARANTINE") facts.push(`Note de l'entrepôt : ${d.note}`);
  if (d?.soldChf) facts.push(`Vendue ${d.soldChf.toFixed(2)} CHF.`);
  if (d?.labelCode) facts.push(`Étiquette ${d.labelCode}.`);
  return (
    <li id={`task-${item.id}`} className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={item.status === "OPEN" ? "amber" : item.status === "DONE" ? "green" : "slate"}>{item.status === "OPEN" ? "À décider" : item.status === "DONE" ? "Décidée" : "Sans suite"}</Chip>
        {item.channel ? <Chip>{CHANNEL_WORD[item.channel] ?? item.channel}</Chip> : null}
        <Chip>{d?.seenBy === "WAREHOUSE" ? "Scannée à l'entrepôt" : "Notée dans le carnet"}</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {WHO[item.createdBy] ?? item.createdBy}, {fmtDayTime(item.createdAt)}
        </span>
      </div>
      <p className="mt-1 font-medium text-slate-900 dark:text-slate-100">{item.title}</p>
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
        {href ? (
          <Link href={href} className={btnCls()}>
            {orderLinkWord(item.channel)}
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
            <input value={decision} onChange={(e) => setDecision(e.target.value)} placeholder="Décision : remboursé 189.00 CHF sur la carte, échange, refusé car portée…" className={`${fieldCls} sm:flex-1`} aria-label={`Décision pour ${item.orderName}`} />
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
