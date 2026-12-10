"use client";

import { useState } from "react";
import { useWarehouse } from "../_lib/context";
import { useLoad } from "../_lib/hooks";
import { payGet, rp, usePayoutsEnabled } from "../_lib/payoutsApi";
import { EmptyState, ErrorNote, KpiTile, Loading, PageHeader, Tabs } from "../_components/ui";
import AdjustmentsTab from "./AdjustmentsTab";
import BalancesTab from "./BalancesTab";
import PayoutsTab from "./PayoutsTab";
import RunTab from "./RunTab";
import UnsettledTab from "./UnsettledTab";
import type { Summary } from "./shared";

type TabId = "payouts" | "run" | "balances" | "adjustments" | "unsettled";

function Treasury() {
  const summary = useLoad<Summary>(() => payGet<Summary>("summary"), [], { intervalMs: 60_000 });
  const [tab, setTab] = useState<TabId>("payouts");
  const t = summary.data?.totals;
  const refresh = () => void summary.reload();

  return (
    <div className="space-y-4">
      <PageHeader title="Trésorerie et versements" subtitle="Ce que nous devons aux partenaires, versement par versement." />
      <ErrorNote error={summary.error} onRetry={refresh} />
      {!t ? (
        summary.loading ? <Loading /> : null
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <KpiTile label="Dans le délai de retour" value={rp(t.inWindow)} />
            <KpiTile label="Disponible" value={rp(t.available)} tone={t.available > 0 ? "green" : undefined} />
            <KpiTile label="En brouillon" value={rp(t.drafted)} sub={`${t.payoutCounts.DRAFT ?? 0} versement(s)`} />
            <KpiTile label="Approuvé" value={rp(t.approved)} sub={`${t.payoutCounts.APPROVED ?? 0} versement(s)`} />
            <KpiTile label="Envoyé à la banque" value={rp(t.sent)} sub={`${t.payoutCounts.SENT ?? 0} versement(s)`} tone={t.sent > 0 ? "amber" : undefined} />
            <KpiTile label="Payé" value={rp(t.paid)} />
          </div>
          <Tabs<TabId>
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "payouts", label: "Versements" },
              { id: "run", label: "Prochain passage" },
              { id: "balances", label: "Soldes", count: t.partners },
              { id: "adjustments", label: "Ajustements" },
              { id: "unsettled", label: "Ventes à régler", count: t.unsettled, tone: "amber" },
            ]}
          />
          {tab === "payouts" ? <PayoutsTab exportConfigured={summary.data?.exportConfigured === true} onChanged={refresh} /> : null}
          {tab === "run" ? <RunTab onChanged={refresh} /> : null}
          {tab === "balances" ? <BalancesTab onChanged={refresh} /> : null}
          {tab === "adjustments" ? <AdjustmentsTab onChanged={refresh} /> : null}
          {tab === "unsettled" ? <UnsettledTab onChanged={refresh} /> : null}
        </>
      )}
    </div>
  );
}

export default function TresoreriePage() {
  const wh = useWarehouse();
  const enabled = usePayoutsEnabled(wh.status === "ready" && wh.isAdmin);
  if (wh.status === "loading" || (wh.isAdmin && enabled === null)) return <Loading />;
  if (enabled !== true) return <EmptyState title="Page indisponible" />;
  return <Treasury />;
}
