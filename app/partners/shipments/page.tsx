"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../_components/Button";
import { Card, CardHeader } from "../_components/Card";
import { EmptyState } from "../_components/EmptyState";
import { TruckIcon } from "../_components/icons";
import { Notice } from "../_components/Notice";
import { PageHeader } from "../_components/PageHeader";
import { ProductThumb } from "../_components/ProductThumb";
import { SkeletonRows } from "../_components/Skeleton";
import { Chip } from "../_components/StatusChip";
import { StockModuleGate } from "../_components/StockModuleGate";
import { HAIRLINE, INPUT, TEXT, TEXT_FAINT, TEXT_MUTED, cx } from "../_components/ui";
import { errorMessage, partnerApi, type InboundShipmentView, type ModelHit } from "../_lib/api";
import { formatDate, pairs } from "../_lib/format";
import { useDebounced } from "../_lib/useApi";

const STATUS: Record<InboundShipmentView["status"], { label: string; tone: "blue" | "amber" | "green" | "neutral" }> = {
  ANNOUNCED: { label: "Annoncé", tone: "blue" },
  RECEIVING: { label: "En réception", tone: "amber" },
  RECEIVED: { label: "Reçu", tone: "green" },
  CANCELLED: { label: "Annulé", tone: "neutral" },
};

type DraftLine = { key: string; gtin: string | null; itemId: string | null; description: string; sizeLabel: string; imageUrl: string | null; qty: number };

/** The whole announcement on one screen: pick the models, say how it travels, send. */
function NewShipment({ onDone, onCancel }: { onDone: (message: string) => void; onCancel: () => void }) {
  const searchId = useId();
  const [q, setQ] = useState("");
  const term = useDebounced(q.trim(), 350);
  const [hits, setHits] = useState<ModelHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [carrier, setCarrier] = useState("");
  const [trackingNumber, setTrackingNumber] = useState("");
  const [shipDate, setShipDate] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (term.length < 3) {
      setHits(null);
      return;
    }
    const mine = ++seq.current;
    setSearching(true);
    partnerApi
      .findModels(term)
      .then((r) => mine === seq.current && setHits(r))
      .catch(() => mine === seq.current && setHits([]))
      .finally(() => mine === seq.current && setSearching(false));
  }, [term]);

  const add = (h: ModelHit) => {
    setLines((prev) => {
      const same = prev.find((l) => l.gtin && l.gtin === h.gtin);
      if (same) return prev.map((l) => (l === same ? { ...l, qty: l.qty + 1 } : l));
      return [...prev, { key: crypto.randomUUID(), gtin: h.gtin, itemId: h.itemId, description: [h.brand, h.name].filter(Boolean).join(" "), sizeLabel: h.sizeLabel ?? "", imageUrl: h.imageUrl, qty: 1 }];
    });
    setQ("");
    setHits(null);
  };
  const addFree = () => {
    setLines((prev) => [...prev, { key: crypto.randomUUID(), gtin: null, itemId: null, description: q.trim(), sizeLabel: "", imageUrl: null, qty: 1 }]);
    setQ("");
    setHits(null);
  };
  const patch = (key: string, p: Partial<DraftLine>) => setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const total = lines.reduce((n, l) => n + l.qty, 0);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await partnerApi.createShipment({
        carrier: carrier || null,
        trackingNumber: trackingNumber || null,
        shipDate: shipDate || null,
        note: note || null,
        lines: lines.map((l) => ({ gtin: l.gtin, itemId: l.itemId, description: l.description, sizeLabel: l.sizeLabel || null, imageUrl: l.imageUrl, qty: l.qty })),
      });
      onDone(`Envoi ${s.reference} annoncé : ${pairs(s.totalExpected)}.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" aria-labelledby="new-shipment">
      <CardHeader id="new-shipment" title="Annoncer un envoi" description="Les paires que vous nous envoyez : l'entrepôt les attend et les pointe à l'arrivée." />

      <div className="mt-4">
        <label htmlFor={searchId} className={cx("mb-1 block text-xs font-medium", TEXT_MUTED)}>
          Ajouter une paire : modèle, référence ou GTIN
        </label>
        <input
          id={searchId}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && hits && hits.length > 0) add(hits[0]);
          }}
          placeholder="ex. Jordan 1 Mid Stealth, ou scannez / collez le GTIN"
          autoComplete="off"
          className={INPUT}
        />
        {searching ? <p className={cx("mt-2 text-xs", TEXT_FAINT)}>Recherche…</p> : null}
        {hits && hits.length > 0 ? (
          <ul className={cx("mt-2 max-h-72 divide-y overflow-auto rounded-lg border", HAIRLINE, "divide-[#EEF0EE] dark:divide-slate-800")}>
            {hits.map((h, i) => (
              <li key={`${h.gtin}-${i}`}>
                <button type="button" onClick={() => add(h)} className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-[#F7F8F7] dark:hover:bg-slate-800">
                  <ProductThumb src={h.imageUrl} />
                  <span className="min-w-0 flex-1">
                    <span className={cx("block truncate text-sm font-medium", TEXT)}>{[h.brand, h.name].filter(Boolean).join(" ")}</span>
                    <span className={cx("block text-xs", TEXT_MUTED)}>
                      Pointure {h.sizeLabel ?? "—"} · {h.gtin}
                    </span>
                  </span>
                  <span className="text-xs font-semibold text-[#017723] dark:text-[#5BE584]">Ajouter</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {term.length >= 3 && !searching && hits && hits.length === 0 ? (
          <div className={cx("mt-2 flex flex-wrap items-center gap-3 text-sm", TEXT_MUTED)}>
            Aucun résultat.
            <Button size="sm" onClick={addFree}>
              Ajouter « {term} » tel quel
            </Button>
          </div>
        ) : null}
      </div>

      {lines.length > 0 ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className={cx("text-left text-xs", TEXT_MUTED)}>
                <th className="py-2 pr-3 font-medium">Paire</th>
                <th className="px-3 py-2 font-medium">Pointure</th>
                <th className="px-3 py-2 text-right font-medium">Quantité</th>
                <th className="py-2 pl-3" />
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.key} className={cx("border-t", HAIRLINE)}>
                  <td className="py-2 pr-3">
                    <div className="flex items-center gap-3">
                      <ProductThumb src={l.imageUrl} />
                      <div className="min-w-0">
                        <div className={cx("max-w-[320px] truncate font-medium", TEXT)}>{l.description}</div>
                        <div className={cx("text-xs", TEXT_FAINT)}>{l.gtin ?? "Sans GTIN : l'entrepôt l'identifiera à l'arrivée"}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <input value={l.sizeLabel} onChange={(e) => patch(l.key, { sizeLabel: e.target.value })} disabled={Boolean(l.gtin)} aria-label="Pointure" className={cx(INPUT, "w-24")} />
                  </td>
                  <td className="px-3 py-2 text-right">
                    <input
                      inputMode="numeric"
                      value={l.qty}
                      onChange={(e) => patch(l.key, { qty: Math.max(1, Math.min(1000, Number(e.target.value.replace(/\D/g, "")) || 1)) })}
                      aria-label="Quantité"
                      className={cx(INPUT, "w-20 text-right tabular-nums")}
                    />
                  </td>
                  <td className="py-2 pl-3 text-right">
                    <Button size="sm" variant="ghost" onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}>
                      Retirer
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className={cx("mt-4 grid gap-3 border-t pt-4 sm:grid-cols-3", HAIRLINE)}>
        <label className="flex flex-col gap-1 text-xs">
          <span className={TEXT_MUTED}>Transporteur</span>
          <input list="carriers" value={carrier} onChange={(e) => setCarrier(e.target.value)} placeholder="La Poste, DHL, UPS…" className={INPUT} />
          <datalist id="carriers">
            {["La Poste", "DHL", "UPS", "FedEx", "DPD", "Remise en main propre"].map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className={TEXT_MUTED}>Numéro de suivi</span>
          <input value={trackingNumber} onChange={(e) => setTrackingNumber(e.target.value)} className={cx(INPUT, "font-mono")} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className={TEXT_MUTED}>Date d'envoi</span>
          <input type="date" value={shipDate} onChange={(e) => setShipDate(e.target.value)} className={INPUT} />
        </label>
        <label className="flex flex-col gap-1 text-xs sm:col-span-3">
          <span className={TEXT_MUTED}>Note pour l'entrepôt (facultatif)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} className={INPUT} />
        </label>
      </div>

      {error ? <Notice tone="error" className="mt-3">{error}</Notice> : null}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button variant="primary" busy={busy} disabled={lines.length === 0} onClick={() => void submit()}>
          Annoncer l'envoi{total > 0 ? ` (${pairs(total)})` : ""}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Annuler
        </Button>
      </div>
    </Card>
  );
}

function ShipmentCard({ s, onCancel, busy }: { s: InboundShipmentView; onCancel: (s: InboundShipmentView) => void; busy: boolean }) {
  const meta = STATUS[s.status];
  const [open, setOpen] = useState(s.status !== "RECEIVED" && s.status !== "CANCELLED");
  return (
    <Card as="section" aria-label={`Envoi ${s.reference}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cx("font-mono text-sm font-semibold", TEXT)}>{s.reference}</span>
            <Chip tone={meta.tone}>{meta.label}</Chip>
          </div>
          <div className={cx("mt-1 text-xs", TEXT_MUTED)}>
            {[s.carrier, s.trackingNumber, s.shipDate ? `envoyé le ${formatDate(s.shipDate)}` : null, `annoncé le ${formatDate(s.createdAt)}`].filter(Boolean).join(" · ")}
          </div>
        </div>
        <div className="text-right">
          <div className={cx("text-sm font-semibold", TEXT)}>
            {s.totalReceived === null ? pairs(s.totalExpected) : `${s.totalReceived} / ${pairs(s.totalExpected)}`}
          </div>
          <div className={cx("text-xs", TEXT_MUTED)}>{s.totalReceived === null ? "annoncées" : "reçues"}</div>
        </div>
      </div>
      {s.note ? <p className={cx("mt-2 text-sm", TEXT_MUTED)}>{s.note}</p> : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>
          {open ? "Masquer le détail" : "Voir le détail"}
        </Button>
        {s.status === "ANNOUNCED" ? (
          <Button size="sm" busy={busy} onClick={() => onCancel(s)}>
            Annuler l'envoi
          </Button>
        ) : null}
      </div>
      {open ? (
        <ul className={cx("mt-3 divide-y border-t", HAIRLINE, "divide-[#EEF0EE] dark:divide-slate-800")}>
          {s.lines.map((l) => (
            <li key={l.id} className="flex items-center gap-3 py-2">
              <ProductThumb src={l.imageUrl} />
              <div className="min-w-0 flex-1">
                <div className={cx("truncate text-sm font-medium", TEXT)}>{l.description ?? l.gtin}</div>
                <div className={cx("text-xs", TEXT_MUTED)}>Pointure {l.sizeLabel ?? "—"}</div>
              </div>
              <div className={cx("text-sm tabular-nums", TEXT)}>
                {l.received === null ? `× ${l.qty}` : <span className={l.received === l.qty ? "text-[#017723] dark:text-[#5BE584]" : l.received > l.qty ? "text-red-600" : "text-amber-700 dark:text-amber-300"}>{l.received} / {l.qty}</span>}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

function ShipmentsScreen() {
  const [list, setList] = useState<InboundShipmentView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = () =>
    partnerApi
      .shipments()
      .then(setList)
      .catch((err) => setError(errorMessage(err)));
  useEffect(() => {
    void load();
  }, []);

  const cancel = async (s: InboundShipmentView) => {
    if (!window.confirm(`Annuler l'envoi ${s.reference} ?`)) return;
    setBusyId(s.id);
    try {
      await partnerApi.cancelShipment(s.id);
      setFlash(`Envoi ${s.reference} annulé.`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Envois"
        description="Annoncez les paires que vous nous envoyez. L'entrepôt les attend, les pointe à l'arrivée et vous voyez ce qui est arrivé."
        actions={
          creating ? undefined : (
            <Button variant="primary" icon={<TruckIcon size={17} />} onClick={() => setCreating(true)}>
              Annoncer un envoi
            </Button>
          )
        }
      />
      {flash ? <Notice tone="success">{flash}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}

      {creating ? (
        <NewShipment
          onCancel={() => setCreating(false)}
          onDone={(m) => {
            setCreating(false);
            setFlash(m);
            void load();
          }}
        />
      ) : null}

      {!list ? (
        <SkeletonRows />
      ) : list.length === 0 && !creating ? (
        <Card as="section">
          <EmptyState
            icon={<TruckIcon size={22} />}
            title="Aucun envoi annoncé"
            action={
              <Button variant="primary" onClick={() => setCreating(true)}>
                Annoncer un envoi
              </Button>
            }
          >
            Indiquez les modèles, pointures et quantités avant de poster vos paires : à leur arrivée, chacune est enregistrée et apparaît dans « Mon stock ».
          </EmptyState>
        </Card>
      ) : (
        list.map((s) => <ShipmentCard key={s.id} s={s} onCancel={(x) => void cancel(x)} busy={busyId === s.id} />)
      )}
    </div>
  );
}

export default function PartnerShipmentsPage() {
  return (
    <StockModuleGate>
      <ShipmentsScreen />
    </StockModuleGate>
  );
}
