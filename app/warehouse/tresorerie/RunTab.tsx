"use client";

import { useState } from "react";
import { errorMessage } from "../_lib/api";
import { fmtDateTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { payGet, payPost, rp, rpNum } from "../_lib/payoutsApi";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Modal, Notice, Td, Th, Toggle, rowCls, tableCls, theadCls } from "../_components/ui";
import type { BuildReport, RunPreview } from "./shared";

export default function RunTab({ onChanged }: { onChanged: () => void }) {
  const [ignoreFrequency, setIgnoreFrequency] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<BuildReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preview = useLoad<RunPreview>(() => payGet<RunPreview>("preview", { ignoreFrequency }), [ignoreFrequency]);
  const p = preview.data;

  const build = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await payPost<BuildReport>("payouts/build", { ignoreFrequency });
      setReport(r);
      setConfirm(false);
      await preview.reload();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Toggle checked={ignoreFrequency} onChange={setIgnoreFrequency} label="Ignorer la fréquence (passage supplémentaire)" />
        <div className="flex gap-2">
          <Btn size="sm" onClick={() => void preview.reload()}>
            Actualiser
          </Btn>
          <Btn size="sm" variant="primary" disabled={!p || p.drafts.length === 0} onClick={() => setConfirm(true)}>
            Créer les brouillons ({p?.drafts.length ?? 0})
          </Btn>
        </div>
      </div>
      {error ? <Notice tone="red">{error}</Notice> : null}
      {report ? (
        <Notice tone="green">
          {report.created.length} brouillon(s) : {report.created.map((c) => `${c.statementNumber} (${rp(c.amountRappen)})`).join(", ") || "aucun"}
          {report.cancelled.length ? ` · ${report.cancelled.length} brouillon(s) retiré(s)` : ""}
        </Notice>
      ) : null}
      <ErrorNote error={preview.error} onRetry={() => void preview.reload()} />

      {!p ? (
        preview.loading ? <Loading /> : null
      ) : (
        <>
          <Card title="À verser" subtitle={`Au ${fmtDateTime(p.cutoff)} · total ${rp(p.totalRappen)}`} flush>
            {p.drafts.length === 0 ? (
              <EmptyState title="Personne à verser pour l'instant" />
            ) : (
              <div className="overflow-x-auto">
                <table className={tableCls}>
                  <thead className={theadCls}>
                    <tr>
                      <Th>Partenaire</Th>
                      <Th>Titulaire</Th>
                      <Th className="text-right">Écritures</Th>
                      <Th className="text-right">Montant CHF</Th>
                      <Th />
                    </tr>
                  </thead>
                  <tbody>
                    {p.drafts.map((d) => (
                      <tr key={d.partnerId} className={rowCls}>
                        <Td className="font-medium">{d.partnerName}</Td>
                        <Td>{d.accountHolder}</Td>
                        <Td className="text-right tabular-nums">{d.entryCount}</Td>
                        <Td className="text-right font-semibold tabular-nums">{rpNum(d.amountRappen)}</Td>
                        <Td>{d.refreshesDraft ? <Chip>Met à jour un brouillon</Chip> : null}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          {p.skipped.length ? (
            <Card title="Écartés" flush>
              <div className="overflow-x-auto">
                <table className={tableCls}>
                  <thead className={theadCls}>
                    <tr>
                      <Th>Partenaire</Th>
                      <Th>Raison</Th>
                      <Th className="text-right">Payable CHF</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.skipped.map((s) => (
                      <tr key={s.partnerId} className={rowCls}>
                        <Td className="font-medium">{s.partnerName}</Td>
                        <Td>
                          <Chip tone={s.reason === "BELOW_MINIMUM" || s.reason === "NOT_DUE" ? "slate" : "amber"}>{s.label}</Chip>
                          <div className="mt-0.5 text-xs text-slate-500">{s.detail}</div>
                        </Td>
                        <Td className="text-right tabular-nums">{rpNum(s.amountRappen)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : null}
        </>
      )}

      <Modal
        open={confirm}
        title="Créer les brouillons"
        onClose={() => setConfirm(false)}
        footer={
          <>
            <Btn variant="ghost" onClick={() => setConfirm(false)}>
              Fermer
            </Btn>
            <Btn variant="primary" busy={busy} onClick={() => void build()}>
              Créer
            </Btn>
          </>
        }
      >
        {p?.drafts.length} brouillon(s) pour {rp(p?.totalRappen ?? 0)}. Rien n'est payé avant l'approbation.
      </Modal>
    </div>
  );
}
