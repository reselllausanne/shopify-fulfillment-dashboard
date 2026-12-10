"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { SaleAllocationView } from "@/lib/warehouse/sales";
import { errorMessage, newOpKey, whGesture, whGet } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { LOCATION_KIND_LABELS, itemTitle } from "../_lib/format";
import { Btn, Field, Modal, Notice, Segmented, inputCls } from "./ui";

/** Channel code → the word a person reads. */
export function saleChannelName(channel: string): string {
  const c = String(channel ?? "").toUpperCase();
  if (c === "SHOPIFY") return "Shopify";
  if (c === "GALAXUS_DIRECT") return "Galaxus direct";
  if (c === "GALAXUS_WAREHOUSE") return "Galaxus entrepôt";
  if (c === "MANUAL") return "Vente manuelle";
  return c ? c[0] + c.slice(1).toLowerCase().replace(/_/g, " ") : "Canal";
}

export function PairRef({ unitId, shortRef, location }: { unitId: string; shortRef: string; location?: string | null }) {
  return (
    <Link href={`/warehouse/stock/${unitId}`} className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-1 text-sm hover:border-slate-400 dark:border-slate-700 dark:bg-slate-900">
      <span className="font-mono font-semibold tracking-wide text-slate-900 dark:text-slate-100">{shortRef.toUpperCase()}</span>
      {location ? <span className="font-semibold text-[#0A7A2C] dark:text-emerald-300">{location}</span> : null}
    </Link>
  );
}

/** A motive is asked before anything that undoes or sets aside: it is what the history will show. */
export function ReasonModal({
  open,
  title,
  text,
  label = "Motif",
  initial = "",
  confirmLabel,
  optional,
  danger,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  text?: string;
  label?: string;
  initial?: string;
  confirmLabel: string;
  optional?: boolean;
  danger?: boolean;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setReason(initial);
      setError(null);
    }
  }, [open, initial]);
  if (!open) return null;
  const valid = optional || reason.trim().length >= 3;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(reason.trim());
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Btn onClick={onClose}>Fermer</Btn>
          <Btn variant={danger ? "danger" : "primary"} busy={busy} disabled={!valid} onClick={() => void submit()}>
            {confirmLabel}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        {text ? <p className="text-sm text-slate-600 dark:text-slate-300">{text}</p> : null}
        <Field label={optional ? `${label} (facultatif)` : label}>
          <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} autoFocus onKeyDown={(e) => e.key === "Enter" && valid && void submit()} />
        </Field>
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}

type ReturnLocation = { id: string; siteId: string; siteCode: string; code: string; kind: string };
type ReturnState = "PENDING" | "PASSED" | "QUARANTINE";

/** A sold pair is physically back: where it is put down and in which state. */
export function ReturnModal({ sale, onClose, onDone }: { sale: SaleAllocationView | null; onClose: () => void; onDone: (message: string) => void }) {
  const { siteId } = useWarehouse();
  const [kind, setKind] = useState<"CUSTOMER_RETURN" | "SHIPMENT_CANCELLED">("CUSTOMER_RETURN");
  const [state, setState] = useState<ReturnState>("PENDING");
  const [locations, setLocations] = useState<ReturnLocation[] | null>(null);
  const [locationId, setLocationId] = useState("");
  const [returnRef, setReturnRef] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sale) return;
    setKind("CUSTOMER_RETURN");
    setState("PENDING");
    setReturnRef("");
    setNote("");
    setError(null);
    setLocations(null);
    let alive = true;
    whGet<{ items: ReturnLocation[] }>("sales/return-locations", { siteId })
      .then((r) => {
        if (!alive) return;
        setLocations(r.items);
        setLocationId(r.items[0]?.id ?? "");
      })
      .catch((err) => alive && setError(errorMessage(err)));
    return () => {
      alive = false;
    };
  }, [sale, siteId]);

  // Quarantine goes to a quarantine zone when there is one.
  useEffect(() => {
    if (!locations?.length) return;
    const wanted = state === "QUARANTINE" ? "QUARANTINE" : "RETURNS";
    const best = locations.find((l) => l.kind === wanted) ?? locations.find((l) => l.kind !== "QUARANTINE") ?? locations[0];
    setLocationId(best.id);
  }, [state, locations]);

  if (!sale) return null;
  const valid = Boolean(locationId) && (state !== "QUARANTINE" || note.trim().length >= 3);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await whGesture<{ savTask?: { id: string; title: string } | null; savReturnFile?: { status: string; message: string | null } | null }>("sales/return", {
        opKey: newOpKey("rt"),
        unitId: sale.unitId,
        locationId,
        kind,
        qcState: state,
        returnRef: returnRef.trim() || null,
        note: note.trim() || null,
      });
      const word = state === "QUARANTINE" ? "Paire revenue, mise en quarantaine." : state === "PASSED" ? "Paire revenue et contrôlée : à ranger." : "Paire revenue : contrôle à faire.";
      const done = r?.savTask ? `${word} Le SAV a une tâche : décider le remboursement.` : word;
      // Whether the Shopify return file is now checked (refund unlocked on the SAV sheet), or why not.
      onDone(r?.savReturnFile?.message ? `${done} ${r.savReturnFile.message}` : done);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Retour en stock"
      footer={
        <>
          <Btn onClick={onClose}>Fermer</Btn>
          <Btn variant="primary" busy={busy} disabled={!valid} onClick={() => void submit()}>
            Enregistrer le retour
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800">
          <div className="font-semibold text-slate-900 dark:text-slate-100">
            {itemTitle(sale.itemBrand, sale.itemName)} {sale.itemSizeLabel ? `· ${sale.itemSizeLabel}` : ""}
          </div>
          <div className="text-slate-600 dark:text-slate-300">
            Paire <span className="font-mono font-semibold">{sale.shortRef.toUpperCase()}</span> · vendue sur {saleChannelName(sale.channel)}, commande {sale.orderRef}
          </div>
        </div>
        <Segmented<"CUSTOMER_RETURN" | "SHIPMENT_CANCELLED">
          value={kind}
          onChange={setKind}
          options={[
            { value: "CUSTOMER_RETURN", label: "Retour du client" },
            { value: "SHIPMENT_CANCELLED", label: "Colis revenu / jamais livré" },
          ]}
        />
        {/* Not a <label>: a click on its text would press the first choice. */}
        <div className="text-sm">
          <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">État de la paire</div>
          <Segmented<ReturnState>
            value={state}
            onChange={setState}
            options={[
              { value: "PENDING", label: "À contrôler" },
              { value: "PASSED", label: "Contrôlée, comme neuve" },
              { value: "QUARANTINE", label: "Problème" },
            ]}
          />
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">La paire revient sans droit de vente : il se redonne sur sa fiche, après contrôle.</div>
          {kind === "CUSTOMER_RETURN" ? (
            <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">« Contrôlée » ou « Problème » débloque le remboursement au SAV ; « À contrôler » le laisse bloqué.</div>
          ) : null}
        </div>
        <Field label="Posée où">
          {locations === null ? (
            <div className="text-sm text-slate-500">Chargement…</div>
          ) : locations.length === 0 ? (
            <Notice tone="amber">Aucune zone de retour, de quarantaine ou de réception sur ce site : en créer une dans Emplacements.</Notice>
          ) : (
            <select value={locationId} onChange={(e) => setLocationId(e.target.value)} className={inputCls}>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.code} · {LOCATION_KIND_LABELS[l.kind] ?? l.kind}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Numéro de retour (facultatif)">
          <input value={returnRef} onChange={(e) => setReturnRef(e.target.value)} className={inputCls} />
        </Field>
        <Field label={state === "QUARANTINE" ? "Problème constaté (obligatoire)" : "Remarque (facultatif)"}>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className={inputCls + " py-2"} />
        </Field>
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}
