"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReturnPair } from "@/shopify/returns/returnPairs";
import { errorMessage, whGesture } from "../_lib/api";
import { unitLabelUrl } from "../_components/units";
import { Btn, Chip, Thumb } from "../_components/ui";

type IntakeAnswer = {
  unit: { id: string; shortRef: string };
  print: { status: "QUEUED"; printerName: string | null } | { status: "NOT_QUEUED"; message: string };
  place: { code: string; shortCode: string } | null;
  noRoom: { familyLabel: string } | null;
  receivingCode: string;
};
type PairState = { pair: ReturnPair; busy: boolean; done: IntakeAnswer | null; error: string | null };

/** Same key for a pair on every try: a second click never creates a second pair. */
export const intakeOpKey = (returnId: string, pairKey: string) => `return-intake:${returnId}:${pairKey}`;

/** Asks the ops return file for its pairs (barcode, name, size), read from Shopify. */
export async function fetchReturnPairs(returnId: string): Promise<ReturnPair[]> {
  const res = await fetch(`/api/ops/returns/${returnId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "pairs" }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || data?.ok === false) throw new Error(String(data?.message ?? `Erreur ${res.status}`));
  return Array.isArray(data?.pairs) ? (data.pairs as ReturnPair[]) : [];
}

/**
 * A returned pair checked « ok » enters the warehouse: its own label is printed at this desk and its rack place is
 * reserved (a level of its family, same model first). When its family has no free level, it says so: add a rack.
 * Runs by itself when shown; a failed pair can be tried again.
 */
export function ReturnIntakePairs({ returnId, orderName, pairs, imageUrl }: { returnId: string; orderName: string; pairs: ReturnPair[]; imageUrl?: string | null }) {
  const [rows, setRows] = useState<PairState[]>(() => pairs.map((pair) => ({ pair, busy: false, done: null, error: pair.problem })));
  const started = useRef(false);

  const take = useCallback(
    async (index: number) => {
      const pair = pairs[index];
      if (!pair.gtin) return;
      setRows((rs) => rs.map((r, i) => (i === index ? { ...r, busy: true, error: null } : r)));
      try {
        const done = await whGesture<IntakeAnswer>("sales/return-intake", {
          opKey: intakeOpKey(returnId, pair.key),
          gtin: pair.gtin,
          name: pair.name,
          styleCode: pair.styleCode,
          sizeLabel: pair.sizeLabel,
          imageUrl: pair.imageUrl ?? imageUrl ?? null,
          ok: true,
          orderRef: orderName,
          returnRef: returnId,
        });
        setRows((rs) => rs.map((r, i) => (i === index ? { ...r, busy: false, done } : r)));
      } catch (err) {
        setRows((rs) => rs.map((r, i) => (i === index ? { ...r, busy: false, error: errorMessage(err) } : r)));
      }
    },
    [pairs, returnId, orderName, imageUrl]
  );

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      for (let i = 0; i < pairs.length; i += 1) await take(i);
    })();
  }, [pairs, take]);

  if (!pairs.length) return <p className="text-sm text-amber-700">Aucune paire lisible dans ce retour : la rentrer sur la page Réception (scan du code-barres de la boîte).</p>;
  return (
    <ul className="space-y-2">
      {rows.map((r, i) => (
        <li key={r.pair.key} className="flex items-start gap-3 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
          <Thumb src={r.pair.imageUrl ?? imageUrl} size={48} />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {r.pair.name}
              {r.pair.sizeLabel ? ` · ${r.pair.sizeLabel}` : ""}
            </div>
            {r.busy ? <div className="text-sm text-slate-500">Création de la paire…</div> : null}
            {r.done ? (
              <>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span>
                    Paire <span className="font-mono font-semibold">{r.done.unit.shortRef.toUpperCase()}</span>
                  </span>
                  {r.done.print.status === "QUEUED" ? (
                    <Chip tone="green">Étiquette imprimée</Chip>
                  ) : (
                    <a className="font-semibold underline" target="_blank" rel="noreferrer" href={unitLabelUrl(r.done.unit.id)}>
                      Ouvrir l&apos;étiquette (PDF)
                    </a>
                  )}
                </div>
                {r.done.place ? (
                  <div className="text-base font-bold text-green-700 dark:text-green-400">Ranger en {r.done.place.shortCode || r.done.place.code}</div>
                ) : r.done.noRoom ? (
                  <div className="text-sm font-semibold text-red-700">
                    Plus de place pour « {r.done.noRoom.familyLabel} » : créer un nouveau rack (Emplacements). En attendant, la paire reste en {r.done.receivingCode}.
                  </div>
                ) : (
                  <div className="text-sm text-slate-600">Posée en {r.done.receivingCode}, à ranger.</div>
                )}
              </>
            ) : null}
            {r.error && !r.busy ? (
              <div className="text-sm text-red-700">
                {r.error}
                {!r.pair.gtin ? " — la rentrer sur la page Réception en scannant le code-barres de la boîte." : null}
              </div>
            ) : null}
          </div>
          {r.error && r.pair.gtin && !r.busy ? <Btn onClick={() => void take(i)}>Réessayer</Btn> : null}
        </li>
      ))}
    </ul>
  );
}
