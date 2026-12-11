"use client";

import { useState } from "react";
import { errorMessage } from "../_lib/api";
import { fmtDateTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { newKey, payGet, payPost, rpNum } from "../_lib/payoutsApi";
import { Btn, Card, EmptyState, ErrorNote, Field, Loading, Notice, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

type Adjustments = {
  items: { id: string; partnerId: string; partnerName: string; amountRappen: number; note: string | null; createdBy: string; createdAt: string }[];
  total: number;
  partners: { id: string; name: string }[];
};

export default function AdjustmentsTab({ onChanged }: { onChanged: () => void }) {
  const list = useLoad<Adjustments>(() => payGet<Adjustments>("adjustments", { limit: 50 }), []);
  const [partnerId, setPartnerId] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  // One key per form: a second click on the same entry can never write it twice.
  const [opKey, setOpKey] = useState(() => newKey("adj"));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: "green" | "red"; text: string } | null>(null);
  const valid = partnerId !== "" && /^-?\d+([.,]\d{1,2})?$/.test(amount.trim()) && Number(amount.replace(",", ".")) !== 0 && note.trim().length >= 5;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await payPost<{ created: boolean }>("adjustments", { partnerId, amountChf: amount.trim().replace(",", "."), note: note.trim(), opKey });
      setResult({ tone: "green", text: r.created ? "Ajustement enregistré." : "Déjà enregistré." });
      setAmount("");
      setNote("");
      setOpKey(newKey("adj"));
      await list.reload();
      onChanged();
    } catch (err) {
      setResult({ tone: "red", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Card title="Nouvel ajustement">
        <div className="grid gap-3 md:grid-cols-[2fr_1fr_3fr_auto] md:items-end">
          <Field label="Partenaire">
            <select className={inputCls} value={partnerId} onChange={(e) => setPartnerId(e.target.value)}>
              <option value="">Choisir…</option>
              {(list.data?.partners ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Montant CHF (− pour retirer)">
            <input className={inputCls} inputMode="decimal" value={amount} placeholder="-12.50" onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label="Motif (obligatoire)">
            <input className={inputCls} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <Btn variant="primary" disabled={!valid} busy={busy} onClick={() => void submit()}>
            Enregistrer
          </Btn>
        </div>
        {result ? <Notice tone={result.tone} className="mt-3">{result.text}</Notice> : null}
      </Card>
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />
      <Card title="Historique" flush>
        {!list.data ? (
          list.loading ? <Loading /> : null
        ) : list.data.items.length === 0 ? (
          <EmptyState title="Aucun ajustement" />
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>Date</Th>
                  <Th>Partenaire</Th>
                  <Th className="text-right">CHF</Th>
                  <Th>Motif</Th>
                  <Th>Par</Th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((a) => (
                  <tr key={a.id} className={rowCls}>
                    <Td className="text-xs text-slate-500">{fmtDateTime(a.createdAt)}</Td>
                    <Td>{a.partnerName}</Td>
                    <Td className={`text-right tabular-nums ${a.amountRappen < 0 ? "text-red-600" : ""}`}>{rpNum(a.amountRappen)}</Td>
                    <Td>{a.note}</Td>
                    <Td className="text-xs text-slate-500">{a.createdBy}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
