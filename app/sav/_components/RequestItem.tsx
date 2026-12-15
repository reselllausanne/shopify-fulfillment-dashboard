"use client";

import Link from "next/link";
import { useState } from "react";
import type { SavRequestRow } from "@/lib/sav/requests";
import { Btn, RequestLine, fieldCls, savApi } from "./ui";

/** One question to Théo and its answer line. Shared by the requests list and the day screen. */
export function RequestItem({ item, admin, onChanged, onError }: { item: SavRequestRow; admin: boolean; onChanged: (item: SavRequestRow) => void; onError: (message: string) => void }) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (action: "approve" | "refuse" | "withdraw" | "reopen") => {
    setBusy(action);
    try {
      const r = await savApi<{ item: SavRequestRow }>(`/api/sav/requests/${item.id}`, { action, answer: answer.trim() || null });
      setAnswer("");
      onChanged(r.item);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Link href={`/sav/commande?q=${encodeURIComponent(item.orderName)}`} className="font-semibold text-slate-900 underline dark:text-slate-100">
          Commande {item.orderName}
        </Link>
      </div>
      <RequestLine item={item}>
        {item.status === "OPEN" && admin ? (
          <>
            <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Réponse (obligatoire pour un refus)" className={`${fieldCls} sm:flex-1`} aria-label={`Réponse pour ${item.orderName}`} />
            <Btn variant="primary" busy={busy === "approve"} disabled={busy !== null} onClick={() => void act("approve")}>
              Accorder
            </Btn>
            <Btn variant="danger" busy={busy === "refuse"} disabled={busy !== null || answer.trim().length === 0} onClick={() => void act("refuse")}>
              Refuser
            </Btn>
          </>
        ) : null}
        {item.status === "OPEN" ? (
          <Btn busy={busy === "withdraw"} disabled={busy !== null} onClick={() => void act("withdraw")}>
            Retirer la demande
          </Btn>
        ) : (
          <Btn busy={busy === "reopen"} disabled={busy !== null} onClick={() => void act("reopen")}>
            Rouvrir
          </Btn>
        )}
      </RequestLine>
    </li>
  );
}
