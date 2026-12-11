"use client";

import { useEffect, useState } from "react";
import type { DirectOpenUnit, DirectShipSelection } from "@/app/lib/scanEngine/types";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import { shortRefOf } from "../_lib/format";
import { Btn, Card, Chip, Modal, Thumb, cx } from "../_components/ui";
import { isPicked, locationLabel } from "../prelevement/pick";
import { siblingAdvice, type Sibling } from "./desk";
import type { PackEntry, Parcel } from "./pack";
import type { Reprint } from "./ship";

/** Pieces of the packing desk screen. No buyer words here (no late alerts, no purchase actions, no customer mails). */

const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

export function Article({ r, size = 56 }: { r: Pick<ShippingRow, "imageUrl" | "productName" | "sizeLabel" | "gtin" | "sku">; size?: number }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Thumb src={r.imageUrl} size={size} alt={r.productName} />
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{r.productName}</div>
        <div className="text-xs text-slate-500 dark:text-slate-400">{[r.sizeLabel, r.sku, r.gtin].filter(Boolean).join(" · ")}</div>
      </div>
    </div>
  );
}

/** Where the pair of one unit is, in words for the table. */
export function Where({ r }: { r: ShippingRow }) {
  if (isPicked(r) && r.pair) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="green">Prélevée</Chip>
        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{shortRefOf(r.pair.unitId)}</span>
      </div>
    );
  }
  if (r.step === "ARRIVED") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="blue">Arrivée</Chip>
        {r.tracking ? <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{r.tracking}</span> : null}
      </div>
    );
  }
  if (r.step === "ON_THE_WAY") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip>En route</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {r.tracking ? <span className="font-mono">{r.tracking}</span> : r.supplierRef}
          {r.eta ? ` · ${day(r.eta)}` : ""}
        </span>
      </div>
    );
  }
  if (r.step === "PICK" && r.pair) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="amber">En rayon</Chip>
        <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{locationLabel(r.pair)}</span>
      </div>
    );
  }
  if (r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED") return <span className="text-xs text-slate-500 dark:text-slate-400">Pas encore là</span>;
  return <span className="text-xs text-slate-500 dark:text-slate-400">{r.note ?? "Autre source"}</span>;
}

const SIBLING_TONE: Record<Sibling["state"], "green" | "amber" | "blue" | "slate"> = {
  PICKED: "green",
  SHELF: "amber",
  ARRIVED: "blue",
  SAME_PARCEL: "blue",
  ON_THE_WAY: "slate",
  IN_PARCEL: "slate",
  TO_BUY: "slate",
  CANCELLED: "slate",
  OTHER: "slate",
};

/** The other pairs of the order, under its parcel. */
export function Siblings({ siblings }: { siblings: Sibling[] }) {
  const advice = siblingAdvice(siblings);
  if (!advice) return null;
  return (
    <div className="border-t border-slate-100 px-4 py-2 dark:border-slate-800">
      <div className={cx("mb-1 text-xs font-semibold", advice.tone === "warn" ? "text-amber-800 dark:text-amber-300" : "text-slate-600 dark:text-slate-300")}>{advice.text}</div>
      <ul className="space-y-1">
        {siblings.map((s) => (
          <li key={s.row.key} className="flex items-center justify-between gap-2">
            <Article r={s.row} size={36} />
            <Chip tone={SIBLING_TONE[s.state]} title={s.words}>
              <span className="max-w-[16rem] truncate">{s.words}</span>
            </Chip>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ParcelCard({
  parcel,
  busy,
  simulated,
  siblings,
  orders,
  onClose,
  onRemove,
}: {
  parcel: Parcel;
  busy: boolean;
  simulated?: string | null;
  siblings: Sibling[];
  /** Orders in a carton (BOX). */
  orders?: number;
  onClose: () => void;
  onRemove: (e: PackEntry) => void;
}) {
  const note = parcel.entries.some((e) => e.box?.deliveryNote);
  const partial = parcel.kind === "ORDER" && !parcel.complete;
  const count = (n: number) => `${n} ${n > 1 ? "paires" : "paire"}`;
  return (
    <Card
      flush
      title={parcel.label}
      subtitle={
        parcel.kind === "BOX"
          ? `${parcel.channelLabel} · ${count(parcel.entries.length)}${orders ? ` · ${orders} commande${orders > 1 ? "s" : ""}` : ""}`
          : `${parcel.channelLabel} · ${parcel.entries.length} sur ${parcel.expected}`
      }
      actions={
        parcel.foreign ? (
          <Chip tone="amber" title="Ce colis est ouvert sur un autre poste : seul ce poste le ferme.">
            Poste {parcel.foreign.label}
          </Chip>
        ) : (
          <Btn variant={partial ? "warn" : "primary"} disabled={busy} onClick={onClose}>
            {parcel.kind === "BOX" ? `Fermer le carton (${count(parcel.entries.length)})` : partial ? `Envoi partiel : ${count(parcel.entries.length)}` : "Fermer le colis"}
          </Btn>
        )
      }
    >
      {simulated ? (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300" title={simulated}>
          À blanc — rien n&apos;est parti
        </div>
      ) : null}
      <ul>
        {parcel.entries.map((e) => (
          <li key={e.key} className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-2 last:border-0 dark:border-slate-800">
            <Article r={e.row} size={44} />
            <div className="flex shrink-0 items-center gap-2">
              {parcel.kind === "BOX" ? <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">{e.row.orderRef}</span> : null}
              {e.scanCode && e.via !== "LABEL" ? <span className="hidden font-mono text-[11px] text-slate-400 sm:inline">{e.scanCode}</span> : null}
              <button type="button" disabled={busy} onClick={() => onRemove(e)} className="min-h-[36px] rounded-md px-2 text-xs text-slate-400 hover:text-red-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-red-400">
                Retirer
              </button>
            </div>
          </li>
        ))}
      </ul>
      {parcel.kind === "ORDER" ? <Siblings siblings={siblings} /> : null}
      {note ? <div className="border-t border-slate-100 px-4 py-2 text-xs font-semibold text-red-700 dark:border-slate-800 dark:text-red-400">Bon de livraison à mettre dans le carton.</div> : null}
    </Card>
  );
}

/** An empty carton of a Galaxus warehouse, always shown (as on /scan). */
export function EmptyBox({ label }: { label: string }) {
  return (
    <Card title={`Carton ${label}`} subtitle="Galaxus entrepôt · 0 paire">
      <p className="text-xs text-slate-500 dark:text-slate-400">Vide. Une paire d&apos;une commande Galaxus entrepôt scannée ici entre dans son carton.</p>
    </Card>
  );
}

export type ShippedItem = { key: string; at: number; label: string; message: string; tone: "ok" | "warn" | "error"; tracking: string | null; shadow: boolean; reprint: Reprint | null };

/** The parcels closed at this desk since the page was opened, with a reprint button. */
export function ShippedList({ items, busy, onReprint }: { items: ShippedItem[]; busy: boolean; onReprint: (i: ShippedItem) => void }) {
  if (!items.length) return null;
  return (
    <Card flush title="Derniers colis de ce poste" className="mb-4">
      <ul>
        {items.map((i) => (
          <li key={i.key} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2 text-sm last:border-0 dark:border-slate-800">
            <div className="min-w-0">
              <span className="font-semibold text-slate-900 dark:text-slate-100">{i.label}</span>
              {i.shadow ? (
                <Chip tone="amber" className="ml-2">
                  À blanc — rien n&apos;est parti
                </Chip>
              ) : null}
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {i.tracking ? <span className="font-mono">{i.tracking} · </span> : null}
                {i.message}
              </div>
            </div>
            {i.reprint ? (
              <Btn size="sm" disabled={busy} onClick={() => onReprint(i)}>
                Réimprimer
              </Btn>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export type SelectRequest = {
  title: string;
  orderLabel: string;
  scannedLineId: string;
  requiresDeliveryNote: boolean;
  units: DirectOpenUnit[];
};

const procTone = (status: string) =>
  /deliver|livr|received|complete/i.test(status)
    ? "border-emerald-200 bg-emerald-50 text-emerald-950"
    : /ship|carrier|transit|route|pick.?up/i.test(status)
      ? "border-blue-200 bg-blue-50 text-blue-950"
      : "border-slate-200 bg-slate-50 text-slate-800";

/**
 * Which pairs go in THIS parcel (the /scan dialog): the scanned line is preselected, the others stay open on the
 * channel (partial shipment). Each open pair shows where its purchase stands.
 */
export function SelectDialog({ request, onDone }: { request: SelectRequest | null; onDone: (selection: DirectShipSelection | null) => void }) {
  const [qty, setQty] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!request) return;
    const scanned = request.units.find((u) => u.isScannedLine || u.lineId === request.scannedLineId);
    setQty({ [scanned?.lineId ?? request.scannedLineId]: 1 });
  }, [request]);
  if (!request) return null;
  const total = request.units.reduce((n, u) => n + Math.max(0, u.remainingQuantity), 0);
  const selected = Object.values(qty).reduce((n, q) => n + Math.max(0, q || 0), 0);
  const submit = () => {
    const selection = Object.entries(qty)
      .map(([lineId, quantity]) => ({ lineId, quantity: Math.max(0, Math.floor(quantity || 0)) }))
      .filter((s) => s.lineId && s.quantity > 0);
    if (selection.length) onDone(selection);
  };
  return (
    <Modal
      open
      wide
      title={request.title}
      onClose={() => onDone(null)}
      footer={
        <div className="flex justify-end gap-2">
          <Btn onClick={() => onDone(null)}>Annuler</Btn>
          <Btn variant="primary" disabled={selected === 0} onClick={submit}>
            {selected > 1 ? `Expédier ${selected} paires` : "Expédier cette paire"}
          </Btn>
        </div>
      }
    >
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Commande <span className="font-mono font-semibold">{request.orderLabel}</span> · {selected} choisie{selected > 1 ? "s" : ""} sur {total} ouverte{total > 1 ? "s" : ""}. Les autres restent ouvertes (envoi partiel).
      </p>
      {total > 1 ? <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">Vérifier ci-dessous si les autres paires sont déjà ici avant de fermer ce colis.</div> : null}
      <ul className="mt-3 max-h-[55vh] space-y-2 overflow-y-auto">
        {request.units.map((u) => {
          const max = Math.max(1, u.remainingQuantity);
          const on = (qty[u.lineId] ?? 0) > 0;
          const scanned = Boolean(u.isScannedLine) || u.lineId === request.scannedLineId;
          return (
            <li key={u.lineId} className={cx("rounded-md border px-3 py-2 text-sm", scanned ? "border-emerald-400 bg-emerald-50/60" : "border-slate-200")}>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={on}
                  onChange={(e) =>
                    setQty((prev) => {
                      const next = { ...prev };
                      if (e.target.checked) next[u.lineId] = Math.max(1, Math.min(max, next[u.lineId] || 1));
                      else delete next[u.lineId];
                      return next;
                    })
                  }
                />
                <span className="min-w-0 flex-1">
                  <span className="font-medium">
                    {u.title}
                    {u.size ? <span className="text-slate-500"> · {u.size}</span> : null}
                  </span>
                  {scanned ? <span className="ml-1 text-[10px] font-semibold uppercase text-emerald-800">scannée</span> : null}
                  <span className="mt-1 flex items-center gap-2 text-xs text-slate-600">
                    ×{u.remainingQuantity} ouverte{u.remainingQuantity > 1 ? "s" : ""}
                    {on && max > 1 ? (
                      <input
                        type="number"
                        min={1}
                        max={max}
                        value={qty[u.lineId]}
                        onChange={(e) => setQty((prev) => ({ ...prev, [u.lineId]: Math.min(max, Math.max(1, Math.floor(Number(e.target.value) || 1))) }))}
                        className="w-14 rounded border border-slate-300 px-1 py-0.5 text-xs"
                      />
                    ) : null}
                  </span>
                </span>
              </label>
              <div className="ml-6 mt-2 space-y-1">
                {(u.procurement ?? []).length ? (
                  (u.procurement ?? []).map((p, i) => {
                    const status = String(p.status ?? "").trim();
                    const eta = p.etaMax ?? p.etaMin;
                    return (
                      <div key={`${p.source}-${p.reference ?? i}-${p.unitIndex}`} className={cx("rounded border px-2 py-1 text-xs", procTone(status))}>
                        <span className="font-semibold">{p.supplier}</span>
                        {p.reference ? <span className="ml-1 font-mono opacity-75">{p.reference}</span> : null}
                        {status ? <span> · {status}</span> : null}
                        {p.trackingNumber ? <span> · suivi {p.trackingNumber}</span> : null}
                        {eta ? <span> · livraison prévue {day(eta)}</span> : null}
                      </div>
                    );
                  })
                ) : (
                  <div className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700">Provenance inconnue : vérifier si la paire est ici.</div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {request.requiresDeliveryNote ? <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">Bon de livraison requis : il s&apos;ouvre avec l&apos;étiquette, les deux vont dans le colis.</div> : null}
    </Modal>
  );
}
