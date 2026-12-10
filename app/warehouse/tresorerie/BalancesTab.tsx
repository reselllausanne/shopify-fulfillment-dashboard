"use client";

import { useState } from "react";
import { errorMessage } from "../_lib/api";
import { fmtDate, fmtDateTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { payGet, payPost, rpNum } from "../_lib/payoutsApi";
import { Btn, Card, Chip, DefList, EmptyState, ErrorNote, Loading, Modal, Notice, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";
import { PROFILE_LABEL, type PartnerBalance, type PartnerDetail } from "./shared";

const PAGE = 25;
type SortKey = "name" | "owed" | "available" | "inWindow" | "drafted" | "inPayment" | "lastPayoutAt";

type LedgerRow = { id: string; kind: string; amountRappen: number; orderRef: string | null; productName: string | null; note: string | null; createdAt: string; createdBy: string };

function Sortable({ label, k, sort, dir, onSort, right }: { label: string; k: SortKey; sort: SortKey; dir: "asc" | "desc"; onSort: (k: SortKey) => void; right?: boolean }) {
  return (
    <Th className={right ? "text-right" : undefined}>
      <button type="button" onClick={() => onSort(k)} className="font-medium hover:text-slate-900 dark:hover:text-slate-100">
        {label}
        {sort === k ? (dir === "asc" ? " ↑" : " ↓") : ""}
      </button>
    </Th>
  );
}

function PartnerDetailModal({ partner, onClose, onChanged }: { partner: PartnerBalance; onClose: () => void; onChanged: () => void }) {
  const detail = useLoad<PartnerDetail>(() => payGet<PartnerDetail>(`partners/${partner.partnerId}`), [partner.partnerId]);
  const [offset, setOffset] = useState(0);
  const ledger = useLoad<{ items: LedgerRow[]; total: number }>(() => payGet(`partners/${partner.partnerId}/ledger`, { limit: 15, offset }), [partner.partnerId, offset]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "green" | "red"; text: string } | null>(null);
  const d = detail.data;
  const status = d ? PROFILE_LABEL[d.profile.status] ?? PROFILE_LABEL.NONE : null;

  const act = async (path: string, okText: string) => {
    setBusy(true);
    setNote(null);
    try {
      await payPost(path);
      setNote({ tone: "green", text: okText });
      await detail.reload();
      onChanged();
    } catch (err) {
      setNote({ tone: "red", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const today = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);

  return (
    <Modal open wide title={partner.partnerName} onClose={onClose}>
      <div className="space-y-4">
        <ErrorNote error={detail.error} onRetry={() => void detail.reload()} />
        {note ? <Notice tone={note.tone}>{note.text}</Notice> : null}
        {!d ? (
          <Loading />
        ) : (
          <>
            <DefList
              rows={[
                ["Dû au total", <strong key="o">CHF {rpNum(partner.owed)}</strong>],
                ["Dans le délai / disponible / brouillon", `${rpNum(partner.inWindow)} / ${rpNum(partner.available)} / ${rpNum(partner.drafted)}`],
                ["En paiement / payé", `${rpNum(partner.inPayment)} / ${rpNum(partner.paid)}`],
                [
                  "Accord",
                  d.agreement
                    ? `v${d.agreement.version} · commission ${(d.agreement.commissionPercentBp / 100).toLocaleString("fr-CH")} %${d.agreement.commissionPercentSource === "DEFAULT" ? " (défaut)" : ""}${d.agreement.commissionFixedRappen ? ` + CHF ${rpNum(d.agreement.commissionFixedRappen)}` : ""}${d.agreement.commissionMinRappen ? `, min. CHF ${rpNum(d.agreement.commissionMinRappen)}` : ""} · retour ${d.agreement.returnWindowDays} j · minimum CHF ${rpNum(d.agreement.minPayoutRappen)} · ${d.agreement.payoutFrequency}`
                    : "Aucun accord en vigueur",
                ],
                ["Coordonnées", status ? <Chip key="s" tone={status.tone}>{status.label}</Chip> : "—"],
                ["Titulaire", d.profile.accountHolder ?? "—"],
                ["IBAN", <span key="i" className="font-mono text-xs">{d.profile.iban ?? "—"}</span>],
                ...(d.profile.pendingIban
                  ? ([
                      ["IBAN demandé", <span key="p" className="font-mono text-xs">{d.profile.pendingIban} ({d.profile.pendingHolder})</span>],
                      ["Attente jusqu'au", fmtDateTime(d.profile.holdUntil)],
                    ] as [string, React.ReactNode][])
                  : []),
              ]}
            />
            <div className="flex flex-wrap gap-2">
              {d.profile.status === "UNVERIFIED" || d.profile.status === "CHANGE_TO_VALIDATE" ? (
                <Btn size="sm" variant="primary" busy={busy} onClick={() => void act(`partners/${partner.partnerId}/profile/verify`, "Coordonnées validées.")}>
                  Valider ces coordonnées
                </Btn>
              ) : null}
              {d.profile.pendingIban ? (
                <Btn size="sm" variant="danger" busy={busy} onClick={() => void act(`partners/${partner.partnerId}/profile/reject`, "Changement refusé : les coordonnées validées restent en vigueur.")}>
                  Refuser le changement
                </Btn>
              ) : null}
              <a className="inline-flex min-h-[36px] items-center rounded-lg border border-slate-300 px-3 text-xs font-semibold hover:bg-slate-50 dark:border-slate-600" target="_blank" rel="noreferrer" href={`/api/partner-payouts/partners/${partner.partnerId}/account.html?from=${from}&to=${today}`}>
                Relevé de compte
              </a>
              <a className="inline-flex min-h-[36px] items-center rounded-lg border border-slate-300 px-3 text-xs font-semibold hover:bg-slate-50 dark:border-slate-600" href={`/api/partner-payouts/partners/${partner.partnerId}/account.csv?from=${from}&to=${today}`}>
                CSV
              </a>
            </div>
            <Card title="Écritures" flush>
              {!ledger.data ? (
                <Loading />
              ) : ledger.data.items.length === 0 ? (
                <EmptyState title="Aucune écriture" />
              ) : (
                <div className="overflow-x-auto">
                  <table className={tableCls}>
                    <thead className={theadCls}>
                      <tr>
                        <Th>Date</Th>
                        <Th>Type</Th>
                        <Th>Commande</Th>
                        <Th className="text-right">CHF</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {ledger.data.items.map((e) => (
                        <tr key={e.id} className={rowCls}>
                          <Td className="text-xs text-slate-500">{fmtDate(e.createdAt)}</Td>
                          <Td>
                            {e.kind}
                            {e.note ? <div className="text-xs text-slate-500">{e.note}</div> : null}
                          </Td>
                          <Td>{e.orderRef ?? ""}</Td>
                          <Td className={`text-right tabular-nums ${e.amountRappen < 0 ? "text-red-600" : ""}`}>{rpNum(e.amountRappen)}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
            {ledger.data && ledger.data.total > 15 ? (
              <div className="flex justify-end gap-2">
                <Btn size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 15))}>
                  Précédent
                </Btn>
                <Btn size="sm" disabled={offset + 15 >= ledger.data.total} onClick={() => setOffset(offset + 15)}>
                  Suivant
                </Btn>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  );
}

export default function BalancesTab({ onChanged }: { onChanged: () => void }) {
  const [sort, setSort] = useState<SortKey>("owed");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<PartnerBalance | null>(null);
  const list = useLoad<{ items: PartnerBalance[]; total: number }>(() => payGet("partners", { sort, dir, limit: PAGE, offset, search }), [sort, dir, offset, search]);
  const total = list.data?.total ?? 0;

  const onSort = (k: SortKey) => {
    if (k === sort) setDir(dir === "asc" ? "desc" : "asc");
    else {
      setSort(k);
      setDir(k === "name" ? "asc" : "desc");
    }
    setOffset(0);
  };
  const head = { sort, dir, onSort };

  return (
    <div className="space-y-3">
      <input className={`${inputCls} max-w-xs`} placeholder="Chercher un partenaire" value={search} onChange={(e) => { setSearch(e.target.value); setOffset(0); }} />
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />
      <Card flush>
        {!list.data ? (
          list.loading ? <Loading /> : null
        ) : list.data.items.length === 0 ? (
          <EmptyState title="Aucun solde" />
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Sortable label="Partenaire" k="name" {...head} />
                  <Sortable label="Dans le délai" k="inWindow" right {...head} />
                  <Sortable label="Disponible" k="available" right {...head} />
                  <Sortable label="Brouillon" k="drafted" right {...head} />
                  <Sortable label="En paiement" k="inPayment" right {...head} />
                  <Sortable label="Dû au total" k="owed" right {...head} />
                  <Sortable label="Dernier versement" k="lastPayoutAt" {...head} />
                  <Th>Coordonnées</Th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((b) => {
                  const s = PROFILE_LABEL[b.profile] ?? PROFILE_LABEL.NONE;
                  return (
                    <tr key={b.partnerId} className={`${rowCls} cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-800/40`} onClick={() => setOpen(b)}>
                      <Td>
                        <div className="font-medium">{b.partnerName}</div>
                        <div className="font-mono text-xs text-slate-500">{b.partnerKey} · {b.saleCount} vente(s)</div>
                      </Td>
                      <Td className="text-right tabular-nums">{rpNum(b.inWindow)}</Td>
                      <Td className="text-right tabular-nums">{rpNum(b.available)}</Td>
                      <Td className="text-right tabular-nums">{rpNum(b.drafted)}</Td>
                      <Td className="text-right tabular-nums">{rpNum(b.inPayment)}</Td>
                      <Td className={`text-right font-semibold tabular-nums ${b.owed < 0 ? "text-red-600" : ""}`}>{rpNum(b.owed)}</Td>
                      <Td className="text-xs text-slate-500">{b.lastPayoutAt ? fmtDate(b.lastPayoutAt) : "—"}</Td>
                      <Td>
                        <Chip tone={s.tone}>{s.label}</Chip>
                      </Td>
                    </tr>
                  );
                })}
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
      {open ? <PartnerDetailModal partner={open} onClose={() => setOpen(null)} onChanged={() => { void list.reload(); onChanged(); }} /> : null}
    </div>
  );
}
