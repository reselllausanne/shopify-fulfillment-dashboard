"use client";

import { useState } from "react";
import { errorMessage } from "../_lib/api";
import { fmtDateTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { downloadText, payGet, payPost, rpNum } from "../_lib/payoutsApi";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, Segmented, Td, Th, rowCls, tableCls, theadCls } from "../_components/ui";
import Ask from "./Ask";
import { STATUS_LABEL, STATUS_TONE, type PayoutRow, type PayoutStatus } from "./shared";

const PAGE = 25;
type Filter = "ALL" | PayoutStatus;
type ExportResult = { msgId: string; executionDate: string; nbOfTxs: number; ctrlSum: string; xml: string; csv: string; statementNumbers: string[] };
type Action = { kind: "paid" | "failed" | "cancel"; row: PayoutRow };

export default function PayoutsTab({ exportConfigured, onChanged }: { exportConfigured: boolean; onChanged: () => void }) {
  const [filter, setFilter] = useState<Filter>("ALL");
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "green" | "red" | "amber"; text: string } | null>(null);
  const [ask, setAsk] = useState<Action | null>(null);

  const list = useLoad<{ items: PayoutRow[]; total: number }>(
    () => payGet("payouts", { status: filter === "ALL" ? undefined : filter, limit: PAGE, offset }),
    [filter, offset]
  );
  const rows = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const chosen = rows.filter((r) => picked.has(r.id));
  const canApprove = chosen.filter((r) => r.status === "DRAFT");
  const canExport = chosen.filter((r) => r.status === "APPROVED" || r.status === "SENT");

  const done = async () => {
    setPicked(new Set());
    await list.reload();
    onChanged();
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await fn();
    } catch (err) {
      setNote({ tone: "red", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const approve = (ids: string[]) =>
    run(async () => {
      const r = await payPost<{ results: { id: string; ok: boolean; error?: string }[] }>("payouts/approve", { ids });
      const failed = r.results.filter((x) => !x.ok);
      setNote(failed.length ? { tone: "amber", text: `${r.results.length - failed.length} approuvé(s), ${failed.length} refusé(s) : ${failed[0].error ?? ""}` } : { tone: "green", text: `${r.results.length} versement(s) approuvé(s).` });
      await done();
    });

  const exportFile = (ids: string[]) =>
    run(async () => {
      const r = await payPost<ExportResult>("payouts/export", { ids });
      downloadText(`${r.msgId}.xml`, r.xml, "application/xml");
      downloadText(`${r.msgId}.csv`, r.csv, "text/csv;charset=utf-8");
      setNote({ tone: "green", text: `Fichier ${r.msgId} : ${r.nbOfTxs} versement(s), total CHF ${r.ctrlSum}, exécution le ${r.executionDate}.` });
      await done();
    });

  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented<Filter>
          value={filter}
          onChange={(v) => {
            setFilter(v);
            setOffset(0);
            setPicked(new Set());
          }}
          options={[
            { value: "ALL", label: "Tous" },
            { value: "DRAFT", label: "Brouillons" },
            { value: "APPROVED", label: "Approuvés" },
            { value: "SENT", label: "Envoyés" },
            { value: "PAID", label: "Payés" },
            { value: "FAILED", label: "Échoués" },
          ]}
        />
        <div className="flex flex-wrap gap-2">
          <Btn size="sm" variant="primary" disabled={canApprove.length === 0} busy={busy} onClick={() => void approve(canApprove.map((r) => r.id))}>
            Approuver ({canApprove.length})
          </Btn>
          <Btn size="sm" disabled={canExport.length === 0 || !exportConfigured} busy={busy} onClick={() => void exportFile(canExport.map((r) => r.id))}>
            Exporter pain.001 ({canExport.length})
          </Btn>
        </div>
      </div>
      {!exportConfigured ? <Notice tone="amber">Compte débiteur non configuré : PAYOUT_DEBTOR_NAME et PAYOUT_DEBTOR_IBAN.</Notice> : null}
      {note ? <Notice tone={note.tone}>{note.text}</Notice> : null}
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />

      <Card flush>
        {!list.data ? (
          list.loading ? <Loading /> : null
        ) : rows.length === 0 ? (
          <EmptyState title="Aucun versement" />
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th />
                  <Th>Relevé</Th>
                  <Th>Partenaire</Th>
                  <Th className="text-right">Montant CHF</Th>
                  <Th>Statut</Th>
                  <Th>IBAN</Th>
                  <Th>Créé</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={rowCls}>
                    <Td>
                      <input type="checkbox" aria-label={`Choisir ${r.statementNumber}`} checked={picked.has(r.id)} onChange={() => toggle(r.id)} className="h-4 w-4" />
                    </Td>
                    <Td>
                      <a href={`/api/partner-payouts/payouts/${r.id}/statement.html`} target="_blank" rel="noreferrer" className="font-mono text-xs font-medium hover:underline">
                        {r.statementNumber}
                      </a>
                      <div className="text-xs text-slate-500">{r.lineCount} ligne(s)</div>
                    </Td>
                    <Td>{r.partnerName}</Td>
                    <Td className="text-right font-semibold tabular-nums">{rpNum(r.amountRappen)}</Td>
                    <Td>
                      <Chip tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Chip>
                      {r.bankReference ? <div className="mt-0.5 text-xs text-slate-500">{r.bankReference}</div> : null}
                      {r.failureReason ? <div className="mt-0.5 text-xs text-red-600">{r.failureReason}</div> : null}
                    </Td>
                    <Td className="font-mono text-xs">{r.ibanMasked}</Td>
                    <Td className="text-xs text-slate-500">{fmtDateTime(r.createdAt)}</Td>
                    <Td>
                      <div className="flex flex-wrap justify-end gap-1">
                        {r.status === "DRAFT" ? (
                          <Btn size="sm" variant="primary" disabled={busy} onClick={() => void approve([r.id])}>
                            Approuver
                          </Btn>
                        ) : null}
                        {r.status === "APPROVED" || r.status === "SENT" ? (
                          <>
                            <Btn size="sm" disabled={busy || !exportConfigured} onClick={() => void exportFile([r.id])}>
                              Exporter
                            </Btn>
                            <Btn size="sm" disabled={busy} onClick={() => setAsk({ kind: "paid", row: r })}>
                              Payé
                            </Btn>
                            <Btn size="sm" variant="ghost" disabled={busy} onClick={() => setAsk({ kind: "failed", row: r })}>
                              Échec
                            </Btn>
                          </>
                        ) : null}
                        {r.status === "DRAFT" || r.status === "APPROVED" ? (
                          <Btn size="sm" variant="ghost" disabled={busy} onClick={() => setAsk({ kind: "cancel", row: r })}>
                            Annuler
                          </Btn>
                        ) : null}
                        <a className="inline-flex min-h-[36px] items-center px-2 text-xs text-slate-500 hover:underline" href={`/api/partner-payouts/payouts/${r.id}/statement.csv`}>
                          CSV
                        </a>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {total > PAGE ? (
        <div className="flex items-center justify-between text-sm text-slate-500">
          <span>
            {offset + 1}–{Math.min(offset + PAGE, total)} sur {total}
          </span>
          <div className="flex gap-2">
            <Btn size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Précédent
            </Btn>
            <Btn size="sm" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
              Suivant
            </Btn>
          </div>
        </div>
      ) : null}

      {ask ? (
        <Ask
          title={`${ask.kind === "paid" ? "Marquer payé" : ask.kind === "failed" ? "Paiement échoué" : "Annuler"} ${ask.row.statementNumber}`}
          label={ask.kind === "paid" ? "Référence bancaire" : "Motif"}
          placeholder={ask.kind === "paid" ? "Référence du débit" : "Pourquoi ?"}
          confirmLabel={ask.kind === "paid" ? "Marquer payé" : ask.kind === "failed" ? "Rendre l'argent au solde" : "Annuler le versement"}
          danger={ask.kind !== "paid"}
          onCancel={() => setAsk(null)}
          onConfirm={async (text) => {
            const path = `payouts/${ask.row.id}/${ask.kind}`;
            await payPost(path, ask.kind === "paid" ? { bankReference: text } : { reason: text });
            setAsk(null);
            await done();
          }}
        />
      ) : null}
    </div>
  );
}
