"use client";

import Link from "next/link";
import { useState } from "react";
import type { SaleAllocationView, SaleReturnRow } from "@/lib/warehouse/sales";
import type { ScanResolution } from "@/lib/warehouse/units";
import { whGet } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { PRESENCE, QC, SALE, fmtDateTime, itemTitle, ownerLabel, ownerTone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { PairRef, ReturnModal, saleChannelName } from "../_components/sales";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { Card, Chip, EmptyState, ErrorNote, Loading, PageHeader, Thumb } from "../_components/ui";

type ScanAnswer = { scan: ScanResolution; sale: { active: SaleAllocationView | null; lastSale: SaleAllocationView | null } | null };

/** Return desk: a sold pair is back in hand. Scan its label, say where it is put down and in which state. */
export default function WarehouseReturnsPage() {
  const wh = useWarehouse();
  const [returning, setReturning] = useState<SaleAllocationView | null>(null);
  const list = useLoad<{ items: SaleReturnRow[] }>(() => whGet("sales/returns", { limit: 80 }), []);

  const flow = useScanFlow(async (code) => {
    const res = await whGet<ScanAnswer>("sales/scan", { code });
    if (res.scan.kind !== "UNIT") {
      flow.notify("warn", "Scanner l'étiquette de la paire revenue.", "hint" in res.scan ? res.scan.hint : undefined);
      return;
    }
    const unit = res.scan.unit;
    if (unit.presence === "OUT" && unit.outReason === "SOLD" && res.sale?.lastSale) {
      setReturning(res.sale.lastSale);
      flow.notify("info", `Paire vendue sur ${saleChannelName(res.sale.lastSale.channel)}, commande ${res.sale.lastSale.orderRef}.`);
      return;
    }
    if (unit.presence === "PRESENT") {
      flow.notify("warn", "Cette paire est déjà comptée en stock.", unit.currentLocationCode ? `Emplacement enregistré : ${unit.currentLocationCode}` : undefined);
      return;
    }
    flow.notify("warn", "Cette paire n'est pas sortie pour une vente : ouvrir sa fiche pour la remettre en stock.", `${itemTitle(unit.itemBrand, unit.itemName)} ${unit.itemSizeLabel ?? ""}`);
  });

  return (
    <>
      <PageHeader
        title="Retours"
        subtitle="Une paire vendue revient : la scanner, dire où elle est posée et dans quel état."
        actions={
          <Link href="/ops/retours" className="inline-flex min-h-[44px] items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100">
            Dossiers retours clients
          </Link>
        }
      />
      <div className="mb-4 space-y-3">
        <ScanInput prompt="Scanner la paire revenue" hint="Sans étiquette lisible : chercher la paire dans Stock (commande ou modèle), puis « Retour » depuis Commandes › Sorties et retours." busy={flow.busy} disabled={wh.readOnly} onScan={flow.submit} />
        <FeedbackBanner feedback={flow.feedback} />
      </div>

      <Card title="Paires revenues" subtitle="Les plus récentes d'abord, avec leur état actuel." flush>
        {list.loading && !list.data ? (
          <Loading />
        ) : list.error ? (
          <ErrorNote error={list.error} onRetry={() => void list.reload()} className="m-3" />
        ) : (list.data?.items.length ?? 0) === 0 ? (
          <EmptyState title="Aucun retour enregistré">Les paires revenues apparaîtront ici.</EmptyState>
        ) : (
          <ul>
            {list.data?.items.map((r, i) => (
              <li key={`${r.unitId}-${r.at}-${i}`} className="grid gap-3 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.8fr)] lg:items-center">
                <div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{r.reason ?? "Retour"}</div>
                  <div className="text-xs text-slate-500">
                    {fmtDateTime(r.at)}
                    {r.orderRef ? ` · commande ${r.orderRef}` : ""}
                    {r.returnRef ? ` · retour ${r.returnRef}` : ""}
                  </div>
                  {r.note ? <div className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{r.note}</div> : null}
                </div>
                <div className="flex min-w-0 items-center gap-3">
                  <Thumb src={r.itemImageUrl} size={44} />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{itemTitle(r.itemBrand, r.itemName)}</div>
                    <div className="text-xs text-slate-500">{r.itemSizeLabel ? `Taille ${r.itemSizeLabel}` : ""}</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <PairRef unitId={r.unitId} shortRef={r.shortRef} location={r.locationCode} />
                  <Chip tone={ownerTone(r.ownerKind)}>{ownerLabel(r.ownerKind, r.ownerName)}</Chip>
                  {r.presence !== "PRESENT" ? <Chip tone={PRESENCE[r.presence]?.tone ?? "slate"}>{PRESENCE[r.presence]?.label ?? r.presence}</Chip> : null}
                  <Chip tone={QC[r.qcState]?.tone ?? "slate"}>{QC[r.qcState]?.label ?? r.qcState}</Chip>
                  <Chip tone={SALE[r.saleState]?.tone ?? "slate"}>{SALE[r.saleState]?.label ?? r.saleState}</Chip>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ReturnModal
        sale={returning}
        onClose={() => setReturning(null)}
        onDone={(message) => {
          flow.notify("ok", message);
          void list.reload();
        }}
      />
    </>
  );
}
