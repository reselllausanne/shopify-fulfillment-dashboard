"use client";

import { useEffect, useState } from "react";
import type { ScanResolution } from "@/lib/warehouse/units";
import { errorMessage, newOpKey, whGesture, whGet } from "../_lib/api";
import { unitLabelUrl } from "../_components/units";
import { Btn, Chip, Thumb } from "../_components/ui";

type Pair = { name: string; brand: string | null; styleCode: string | null; sizeLabel: string | null; imageUrl: string | null };
type IntakeAnswer = {
  unit: { id: string; shortRef: string };
  print: { status: "QUEUED"; printerName: string | null } | { status: "NOT_QUEUED"; message: string };
  place: { code: string; shortCode: string } | null;
  noRoom: { familyLabel: string } | null;
  receivingCode: string;
};

/** What the catalogue says this barcode is: one known variant, or the agreeing catalogue rows. Null when unsure. */
function pairOf(res: ScanResolution): Pair | null {
  if (res.kind !== "GTIN") return null;
  const r = res.resolution;
  if (r.status === "ITEM") return { name: r.item.name, brand: r.item.brand, styleCode: r.item.styleCode, sizeLabel: r.item.sizeEu ? `EU ${r.item.sizeEu}` : r.item.sizeLabel, imageUrl: r.item.imageUrl };
  if (r.status === "CANDIDATES" && r.agree && r.candidates[0]) {
    const c = r.candidates[0];
    return { name: c.name, brand: c.brand, styleCode: c.styleCode, sizeLabel: c.sizeEu ? `EU ${c.sizeEu}` : c.sizeLabel, imageUrl: c.imageUrl };
  }
  return null;
}

/**
 * A barcode no open order waits for (bought twice, order already shipped or cancelled): the pair is named from the
 * catalogue and goes into the warehouse stock in one click — own pair, label printed here, rack place reserved.
 * Linking it to an order from the list (« C'est cette paire ») stays possible for a box with another barcode.
 */
export function NoOrderToStock({ code }: { code: string }) {
  const [pair, setPair] = useState<Pair | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<IntakeAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setPair(undefined);
    setDone(null);
    setError(null);
    whGet<ScanResolution>("scan", { code })
      .then((r) => !dead && setPair(pairOf(r)))
      .catch(() => !dead && setPair(null));
    return () => {
      dead = true;
    };
  }, [code]);

  const toStock = async () => {
    if (!pair) return;
    if (!window.confirm(`Rentrer en stock :\n\n${pair.name}${pair.sizeLabel ? ` (${pair.sizeLabel})` : ""}\n\nUne étiquette sort et une place en rack est réservée.`)) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await whGesture<IntakeAnswer>("sales/return-intake", {
        opKey: newOpKey("noorder"),
        gtin: code,
        name: pair.name,
        brand: pair.brand,
        styleCode: pair.styleCode,
        sizeLabel: pair.sizeLabel,
        imageUrl: pair.imageUrl,
        ok: true,
        origin: "NO_ORDER",
        note: "Sans commande à l'emballage",
      });
      setDone(answer);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (pair === undefined) return <span className="text-xs">Lecture du catalogue…</span>;
  if (!pair) return <span>Paire inconnue du catalogue : la rentrer par Réception pour l&apos;identifier.</span>;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Thumb src={pair.imageUrl} size={40} />
      <div className="min-w-0">
        <div className="font-semibold">
          {pair.name}
          {pair.sizeLabel ? ` · ${pair.sizeLabel}` : ""}
        </div>
        {done ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>
              Paire <span className="font-mono font-semibold">{done.unit.shortRef.toUpperCase()}</span> en stock
            </span>
            {done.print.status === "QUEUED" ? (
              <Chip tone="green">Étiquette imprimée</Chip>
            ) : (
              <a className="font-semibold underline" target="_blank" rel="noreferrer" href={unitLabelUrl(done.unit.id)}>
                Ouvrir l&apos;étiquette (PDF)
              </a>
            )}
            {done.place ? (
              <b className="text-green-700 dark:text-green-400">Ranger en {done.place.shortCode || done.place.code}</b>
            ) : done.noRoom ? (
              <b className="text-red-700">Plus de place pour « {done.noRoom.familyLabel} » : la paire reste en {done.receivingCode}.</b>
            ) : (
              <span>Posée en {done.receivingCode}, à ranger.</span>
            )}
          </div>
        ) : (
          <div className="text-xs">Aucune commande ouverte n&apos;attend ce code.</div>
        )}
        {error ? <div className="text-red-700">{error}</div> : null}
      </div>
      {!done ? (
        <Btn size="sm" variant="primary" disabled={busy} onClick={() => void toStock()}>
          {busy ? "Création…" : "Rentrer en stock"}
        </Btn>
      ) : null}
    </div>
  );
}
