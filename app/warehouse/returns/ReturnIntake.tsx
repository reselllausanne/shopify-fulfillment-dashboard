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
export function ReturnIntakePairs({
  returnId,
  orderName,
  pairs: given,
  imageUrl,
  scannedGtin,
  fallbackName,
}: {
  returnId: string;
  orderName: string;
  pairs: ReturnPair[];
  imageUrl?: string | null;
  /** The box barcode just scanned for this return: it fills the one pair the file knows without a barcode. */
  scannedGtin?: string | null;
  /** The file's article, for a file that lists no pair at all (with the scanned barcode, it is the pair). */
  fallbackName?: string | null;
}) {
  // A file that knows a pair without its barcode (a parcel that came back undelivered, a marketplace line): the box
  // barcode scanned here gives it, never a trip to Réception (which sends a return back to this page).
  const [pairs, setPairs] = useState<ReturnPair[]>(() => {
    const missing = given.filter((p) => !p.gtin);
    const code = String(scannedGtin ?? "").replace(/\D/g, "");
    if (!given.length && code && fallbackName) return [{ key: "scan:0", sku: null, gtin: code, name: fallbackName, sizeLabel: null, styleCode: null, imageUrl: null, problem: null }];
    return missing.length === 1 && code ? given.map((p) => (p.gtin ? p : { ...p, gtin: code, problem: null })) : given;
  });
  const [rows, setRows] = useState<PairState[]>(() => pairs.map((pair) => ({ pair, busy: false, done: null, error: pair.gtin ? pair.problem : null })));
  const [codes, setCodes] = useState<Record<string, string>>({});
  const started = useRef(false);

  const take = useCallback(
    async (index: number, gtinOverride?: string) => {
      const pair = gtinOverride ? { ...pairs[index], gtin: gtinOverride } : pairs[index];
      if (!pair.gtin) return;
      if (gtinOverride) {
        setPairs((ps) => ps.map((p, i) => (i === index ? pair : p)));
        setRows((rs) => rs.map((r, i) => (i === index ? { ...r, pair } : r)));
      }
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

  if (!pairs.length) return <p className="text-sm text-amber-700">Aucune paire lisible dans ce retour : scanner le code-barres de la boîte en haut de cette page (Retours).</p>;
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
            {!r.pair.gtin && !r.done ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const code = String(codes[r.pair.key] ?? "").replace(/\D/g, "");
                  if (code.length >= 8) void take(i, code);
                }}
              >
                <span className="text-sm text-amber-800">Code-barres inconnu du dossier : scanner celui de la boîte.</span>
                <input
                  autoFocus
                  inputMode="numeric"
                  className="h-10 w-48 rounded-lg border-2 border-slate-300 px-2 font-mono focus:border-[#02C73A] focus:outline-none dark:border-slate-600 dark:bg-slate-900"
                  placeholder="Code-barres de la boîte"
                  value={codes[r.pair.key] ?? ""}
                  onChange={(e) => setCodes((c) => ({ ...c, [r.pair.key]: e.target.value }))}
                  aria-label="Code-barres de la boîte"
                />
                <Btn type="submit">Rentrer en stock</Btn>
              </form>
            ) : null}
            {r.error && !r.busy ? <div className="text-sm text-red-700">{r.error}</div> : null}
          </div>
          {r.error && r.pair.gtin && !r.busy ? <Btn onClick={() => void take(i)}>Réessayer</Btn> : null}
        </li>
      ))}
    </ul>
  );
}
