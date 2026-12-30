"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { surplusOpKey, surplusWords, type SurplusVerdict } from "@/lib/warehouse/surplus";
import type { ScanResolution } from "@/lib/warehouse/units";
import { errorMessage, newOpKey, whGesture, whGet, SCAN_TIMEOUT_MS } from "../_lib/api";
import { unitLabelUrl } from "./units";
import { Btn, Chip, Thumb, Toggle } from "./ui";

export type SurplusTrue = Extract<SurplusVerdict, { surplus: true }>;

type Pair = { name: string; brand: string | null; styleCode: string | null; sizeLabel: string | null; imageUrl: string | null };
export type IntakeAnswer = {
  unit: { id: string; shortRef: string };
  print: { status: "QUEUED"; printerName: string | null } | { status: "NOT_QUEUED"; message: string };
  place: { code: string; shortCode: string } | null;
  noRoom: { familyLabel: string } | null;
  receivingCode: string;
  replayed?: boolean;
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
 * A pair in hand that no order wants (order cancelled, double buy, buy without an order, barcode nothing waits for):
 * one amber card in plain words and one button. The pair enters the warehouse as our own stock, label printed here,
 * rack place reserved; « boîte abîmée / paire pas neuve » sends it to quarantine instead. The action key is the parcel's
 * (AWB, else StockX order number): a retry or a second scan of the same parcel gives the same pair, never two.
 */
export function SurplusCard({
  code,
  verdict,
  onClose,
  onDone,
  run,
}: {
  code: string;
  verdict: SurplusTrue;
  onClose?: () => void;
  onDone?: (answer: IntakeAnswer) => void;
  /** The desk's scan lock (`flow.run`): the entry is saved under it, so the next box read meanwhile waits its turn instead of closing this card before « Ranger en … » is shown. */
  run?: (fn: () => Promise<void>) => Promise<boolean>;
}) {
  const id = verdict.identity;
  const gtin = id.gtin;
  const words = surplusWords(verdict);
  const [pair, setPair] = useState<Pair | null | undefined>(gtin ? undefined : null);
  const [damaged, setDamaged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<IntakeAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Drawn once per card: the parcel's own key, or a fresh one for a bare barcode (two pairs of one size are two pairs).
  const [opKey] = useState(() => surplusOpKey(id, () => newOpKey("noorder")));

  useEffect(() => {
    if (!gtin) {
      setPair(null);
      return;
    }
    let dead = false;
    setPair(undefined);
    whGet<ScanResolution>("scan", { code: gtin }, { timeoutMs: SCAN_TIMEOUT_MS })
      .then((r) => !dead && setPair(pairOf(r)))
      .catch(() => !dead && setPair(null));
    return () => {
      dead = true;
    };
  }, [gtin]);

  const name = pair?.name ?? id.name;
  const size = pair?.sizeLabel ?? id.size;

  const toStock = async () => {
    if (!gtin || !name) return;
    setBusy(true);
    setError(null);
    if (run) {
      const started = await run(save);
      if (!started) {
        setError("Une autre boîte est en cours d'enregistrement : réessayez dans un instant.");
        setBusy(false);
      }
      return;
    }
    await save();
  };
  const save = async () => {
    if (!gtin || !name) return;
    try {
      const refs = [id.stockxOrderNumber ? { namespace: "STOCKX_ORDER", value: id.stockxOrderNumber, note: "Achat StockX sans commande" } : null, id.awb ? { namespace: "AWB", value: id.awb, note: "Colis StockX" } : null].filter(Boolean);
      const answer = await whGesture<IntakeAnswer>("sales/return-intake", {
        opKey,
        gtin,
        name,
        brand: pair?.brand ?? null,
        styleCode: pair?.styleCode ?? null,
        sizeLabel: size,
        imageUrl: pair?.imageUrl ?? null,
        ok: !damaged,
        origin: "NO_ORDER",
        orderRef: verdict.orderRef,
        note: [words.title, damaged ? "Boîte abîmée ou paire pas neuve : à contrôler" : null].filter(Boolean).join(" · "),
        externalRefs: refs,
      });
      setDone(answer);
      onDone?.(answer);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const facts = [id.stockxOrderNumber ? `StockX ${id.stockxOrderNumber}` : null, id.awb && id.awb !== id.stockxOrderNumber ? `colis ${id.awb}` : null, id.sku ? `SKU ${id.sku}` : null, gtin ? `code ${gtin}` : null].filter(Boolean).join(" · ");

  return (
    <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 text-amber-950 dark:bg-amber-950 dark:text-amber-100" role="status">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-lg font-bold leading-snug md:text-xl">{words.title}</div>
          <div className="mt-0.5 text-sm">{words.detail}</div>
        </div>
        {onClose ? (
          <Btn size="sm" onClick={onClose}>
            Fermer
          </Btn>
        ) : null}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg bg-white/70 p-3 dark:bg-slate-900/40">
        <Thumb src={pair?.imageUrl ?? null} size={56} />
        <div className="min-w-0 flex-1">
          <div className="text-base font-semibold">
            {pair === undefined ? "Lecture du catalogue…" : name ? `${name}${size ? ` · ${size}` : ""}` : "Paire inconnue du catalogue"}
          </div>
          {facts ? <div className="text-xs opacity-80">{facts}</div> : null}
        </div>
      </div>

      {!gtin ? (
        <div className="mt-3 text-base font-semibold">Scanne le code-barres de la boîte pour dire quelle paire c&apos;est.</div>
      ) : pair !== undefined && !name ? (
        <div className="mt-3 text-sm">
          Le catalogue ne connaît pas ce code-barres.{" "}
          <Link className="font-semibold underline" href={`/warehouse/reception?code=${encodeURIComponent(gtin)}`}>
            L&apos;identifier sur la page Réception
          </Link>{" "}
          (recherche du modèle, puis la même mise en stock).
        </div>
      ) : done ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-base">
          <span>
            Paire <span className="font-mono font-semibold">{done.unit.shortRef.toUpperCase()}</span> en stock{done.replayed ? " (déjà faite)" : ""}.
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
            <b className="text-red-700 dark:text-red-300">Plus de place pour « {done.noRoom.familyLabel} » : la paire reste en {done.receivingCode}.</b>
          ) : (
            <span>Posée en {done.receivingCode}{damaged ? ", en quarantaine" : ", à ranger"}.</span>
          )}
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Btn variant="primary" size="xl" className="min-w-[240px]" busy={busy} disabled={pair === undefined || !name} onClick={() => void toStock()}>
            Mettre en stock
          </Btn>
          <Toggle checked={damaged} onChange={setDamaged} disabled={busy} label="Boîte abîmée / paire pas neuve" />
          {damaged ? <span className="text-sm">Elle ira en quarantaine, pas en vente.</span> : null}
        </div>
      )}
      {error ? <div className="mt-2 text-sm font-semibold text-red-700 dark:text-red-300">{error}</div> : null}
    </div>
  );
}
