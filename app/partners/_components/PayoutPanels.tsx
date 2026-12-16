"use client";

import { useState } from "react";
import { Button } from "./Button";
import { Card, CardHeader } from "./Card";
import { EmptyState } from "./EmptyState";
import { WalletIcon } from "./icons";
import { KpiTile } from "./KpiTile";
import { Notice } from "./Notice";
import { Chip } from "./StatusChip";
import { HAIRLINE, LINK, TABLE_HEAD, TEXT_FAINT, TEXT_MUTED, cx } from "./ui";
import { errorMessage } from "../_lib/api";
import { formatDate } from "../_lib/format";
import { formatRappen, payoutsApi, type PartnerSaleLine } from "../_lib/payoutsApi";
import { useApi } from "../_lib/useApi";

/** Balance tiles and the list of paid sales of the depositor (payouts module), shared by Solde and Ventes. */

export const PAGE = 25;

const BLOCKED: Record<string, string> = {
  NO_PROFILE: "Coordonnées bancaires manquantes.",
  UNVERIFIED: "Coordonnées bancaires en cours de validation.",
  IBAN_PENDING: "Changement d'IBAN en cours de validation.",
  IBAN_HOLD: "Versements en pause 48 h après le changement d'IBAN.",
  IBAN_INVALID: "IBAN invalide.",
};

const SALE_STATE: Record<PartnerSaleLine["state"], { label: string; tone: "blue" | "amber" | "green" | "neutral" | "red" }> = {
  IN_WINDOW: { label: "Délai de retour", tone: "neutral" },
  AVAILABLE: { label: "Disponible", tone: "blue" },
  IN_PAYOUT: { label: "Versement en cours", tone: "amber" },
  PAID: { label: "Payé", tone: "green" },
  RETURNED: { label: "Retournée", tone: "red" },
};

const day = (d: Date) => d.toISOString().slice(0, 10);

export function Pager({ total, offset, size, onChange }: { total: number; offset: number; size: number; onChange: (offset: number) => void }) {
  if (total <= size) return null;
  return (
    <div className={cx("flex items-center justify-between border-t px-4 py-3 text-sm", HAIRLINE, TEXT_MUTED)}>
      <span>
        {offset + 1} à {Math.min(offset + size, total)} sur {total}
      </span>
      <div className="flex gap-2">
        <Button size="sm" disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - size))}>
          Précédent
        </Button>
        <Button size="sm" disabled={offset + size >= total} onClick={() => onChange(offset + size)}>
          Suivant
        </Button>
      </div>
    </div>
  );
}

export function Th({ children, right }: { children?: React.ReactNode; right?: boolean }) {
  return <th className={cx(TABLE_HEAD, right && "text-right")}>{children}</th>;
}
export const tdCls = "px-4 py-2.5 align-top text-sm";

export function BalanceTab() {
  const balance = useApi(() => payoutsApi.balance(), []);
  const b = balance.data;
  const to = new Date();
  const from = new Date(to.getTime() - 90 * 86_400_000);
  return (
    <div className="space-y-4">
      {balance.error ? <Notice tone="error">{errorMessage(balance.error)}</Notice> : null}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiTile label="En attente" value={formatRappen(b?.pending)} hint="Vendu, dans le délai de retour" loading={!b && !balance.error} />
        <KpiTile label="Disponible" value={formatRappen(b?.available)} hint="Versé au prochain passage" accent loading={!b && !balance.error} />
        <KpiTile label="En cours de paiement" value={formatRappen(b?.inPayment)} loading={!b && !balance.error} />
        <KpiTile label="Déjà payé" value={formatRappen(b?.paid)} loading={!b && !balance.error} />
      </div>
      {b ? (
        <Card>
          <CardHeader title="Prochain versement" />
          <div className="mt-3 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <span className="text-xl font-semibold tabular-nums">{formatDate(b.next.date)}</span>
            {b.next.amountRappen !== null ? (
              <span className="text-xl font-semibold tabular-nums">{formatRappen(b.next.amountRappen)}</span>
            ) : (
              <span className={cx("text-sm", TEXT_MUTED)}>{BLOCKED[b.next.blockedBy ?? ""] ?? b.next.blockedBy}</span>
            )}
          </div>
          <p className={cx("mt-2 text-xs", TEXT_FAINT)}>Minimum de versement : {formatRappen(b.next.minimumRappen)}</p>
        </Card>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <a className={LINK} href={payoutsApi.accountUrl("html", day(from), day(to))} target="_blank" rel="noreferrer">
          Relevé de compte (90 jours)
        </a>
        <a className={LINK} href={payoutsApi.accountUrl("csv", day(from), day(to))}>
          Télécharger en CSV
        </a>
      </div>
    </div>
  );
}


export function SalesTab() {
  const [offset, setOffset] = useState(0);
  const list = useApi(() => payoutsApi.sales(PAGE, offset), [offset]);
  const items = list.data?.items ?? [];
  return (
    <Card flush>
      {list.error ? (
        <div className="p-4">
          <Notice tone="error">{errorMessage(list.error)}</Notice>
        </div>
      ) : !list.data ? (
        <p className={cx("p-4 text-sm", TEXT_MUTED)}>Chargement…</p>
      ) : items.length === 0 ? (
        <EmptyState icon={<WalletIcon size={22} />} title="Aucune vente pour l'instant" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <Th>Vente</Th>
                <Th>Statut</Th>
                <Th right>Prix</Th>
                <Th right>Commission et frais</Th>
                <Th right>Net</Th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => {
                const st = SALE_STATE[s.state];
                return (
                  <tr key={s.id} className={cx("border-b last:border-0", HAIRLINE)}>
                    <td className={tdCls}>
                      <div className="font-medium">{s.productName ?? "Paire"}</div>
                      <div className={cx("text-xs", TEXT_FAINT)}>
                        {[s.sizeLabel ? `Pointure ${s.sizeLabel}` : null, s.orderRef, formatDate(s.date)].filter(Boolean).join(" · ")}
                      </div>
                    </td>
                    <td className={tdCls}>
                      <Chip tone={st.tone}>{st.label}</Chip>
                      {s.state === "IN_WINDOW" ? <div className={cx("mt-0.5 text-xs", TEXT_FAINT)}>Payable dès le {formatDate(s.availableAt)}</div> : null}
                      {s.statementNumber ? <div className={cx("mt-0.5 font-mono text-xs", TEXT_FAINT)}>{s.statementNumber}</div> : null}
                    </td>
                    <td className={cx(tdCls, "text-right tabular-nums")}>{formatRappen(s.salePriceRappen)}</td>
                    <td className={cx(tdCls, "text-right tabular-nums")}>{formatRappen(s.commissionRappen + s.feesRappen)}</td>
                    <td className={cx(tdCls, "text-right font-medium tabular-nums")}>{formatRappen(s.netRappen)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Pager total={list.data?.total ?? 0} offset={offset} size={PAGE} onChange={setOffset} />
    </Card>
  );
}

