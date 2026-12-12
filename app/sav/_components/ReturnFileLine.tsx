"use client";

import Link from "next/link";
import type { ReturnFileRow } from "@/lib/sav/today";
import { AskTheo } from "./AskTheo";
import { orderHref, orderLinkWord } from "./TaskItem";
import { Chip, btnCls, fmtDay } from "./ui";

/**
 * One open return file (Shopify or Decathlon) as « SAV aujourd'hui » and the owner's dashboard show it: who must
 * act now (the warehouse scans it at arrival, the SAV decides once it is there), with the way to the file.
 */
export function ReturnFileLine({ r, children }: { r: ReturnFileRow; children?: React.ReactNode }) {
  const channel = r.platform === "decathlon" ? "DECATHLON" : "SHOPIFY";
  const href = orderHref(channel, r.orderName);
  return (
    <li className="rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={r.owner === "WAREHOUSE" ? "slate" : "amber"}>{r.owner === "WAREHOUSE" ? "Entrepôt" : "SAV"}</Chip>
        <Chip>{r.platform === "decathlon" ? "Decathlon" : "Shopify"}</Chip>
        <span className="font-medium text-slate-900 dark:text-slate-100">{r.orderName}</span>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          ouvert le {fmtDay(r.createdAt)}
          {r.receivedAt ? ` · reçu le ${fmtDay(r.receivedAt)}` : ""}
          {r.labelNumber ? ` · étiquette ${r.labelNumber}` : ""}
        </span>
      </div>
      {r.productTitle ? <p className="mt-1 text-slate-900 dark:text-slate-100">{r.productTitle}</p> : null}
      <p className="text-slate-700 dark:text-slate-300">{r.word}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {href ? (
          <Link href={href} className={btnCls()}>
            {orderLinkWord(channel)}
          </Link>
        ) : null}
        <Link href={`/ops/retours?retour=${r.id}`} className={btnCls("primary")}>
          Traiter le retour
        </Link>
        {children}
        <AskTheo order={r.orderName} />
      </div>
    </li>
  );
}
