"use client";

import { useState } from "react";
import { errorMessage } from "../_lib/api";
import { fmtDateTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { payGet, payPost } from "../_lib/payoutsApi";
import { Btn, Card, EmptyState, ErrorNote, Field, Loading, Modal, Notice, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";
import type { UnsettledSale } from "./shared";

function SettleModal({ sale, onClose, onDone }: { sale: UnsettledSale; onClose: () => void; onDone: () => Promise<void> }) {
  const [price, setPrice] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const priced = price.trim() !== "";
  const valid = !priced || (/^\d+([.,]\d{1,2})?$/.test(price.trim()) && note.trim().length >= 5);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await payPost(`unsettled/${sale.allocationId}/settle`, { salePriceChf: priced ? price.trim().replace(",", ".") : undefined, note: note.trim() });
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={`Régler ${sale.orderRef}`}
      onClose={onClose}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Fermer
          </Btn>
          <Btn variant="primary" disabled={!valid} busy={busy} onClick={() => void submit()}>
            {priced ? "Régler avec ce prix" : "Réessayer"}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-sm">
          {sale.productName} {sale.sizeLabel ? `· ${sale.sizeLabel}` : ""} · {sale.partnerName}
        </div>
        <Notice tone="amber">{sale.reason}</Notice>
        <Field label="Prix de vente CHF (vide : réessayer tel quel)">
          <input className={inputCls} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
        {priced ? (
          <Field label="Motif (obligatoire)">
            <input className={inputCls} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
          </Field>
        ) : null}
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}

export default function UnsettledTab({ onChanged }: { onChanged: () => void }) {
  const list = useLoad<{ items: UnsettledSale[] }>(() => payGet("unsettled"), []);
  const [open, setOpen] = useState<UnsettledSale | null>(null);

  return (
    <div className="space-y-3">
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />
      <Card flush>
        {!list.data ? (
          list.loading ? <Loading /> : null
        ) : list.data.items.length === 0 ? (
          <EmptyState title="Toutes les ventes sont réglées" />
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>Commande</Th>
                  <Th>Partenaire</Th>
                  <Th>Produit</Th>
                  <Th>Parti le</Th>
                  <Th>Raison</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((s) => (
                  <tr key={s.allocationId} className={rowCls}>
                    <Td className="font-medium">
                      {s.orderRef}
                      <div className="text-xs text-slate-500">{s.channel}</div>
                    </Td>
                    <Td>{s.partnerName}</Td>
                    <Td>
                      {s.productName} {s.sizeLabel ? <span className="text-slate-500">· {s.sizeLabel}</span> : null}
                    </Td>
                    <Td className="text-xs text-slate-500">{fmtDateTime(s.shippedAt)}</Td>
                    <Td className="text-xs">{s.reason}</Td>
                    <Td>
                      <Btn size="sm" onClick={() => setOpen(s)}>
                        Régler
                      </Btn>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {open ? (
        <SettleModal
          sale={open}
          onClose={() => setOpen(null)}
          onDone={async () => {
            setOpen(null);
            await list.reload();
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}
