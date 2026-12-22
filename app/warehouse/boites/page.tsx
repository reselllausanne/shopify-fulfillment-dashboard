"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import type { CaseListRow } from "@/lib/warehouse/cases";
import type { ScanResolution } from "@/lib/warehouse/units";
import { whGet, SCAN_TIMEOUT_MS } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { LOCATION_KIND_LABELS, fmtAge, itemTitle } from "../_lib/format";
import { useLoad, useStockChanged } from "../_lib/hooks";
import { caseCodeOf, caseHref } from "../_components/cases";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { OwnerChip } from "../_components/units";
import { Btn, Card, Chip, EmptyState, ErrorNote, KpiTile, Loading, PageHeader, Segmented, Td, Th, Thumb, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

type Status = "ACTIVE" | "RETIRED" | "ALL";
type CaseList = { rows: CaseListRow[]; totals: { boxes: number; pieces: number; empty: number } };

function BoxesInner() {
  const router = useRouter();
  const params = useSearchParams();
  const { siteId, readOnly } = useWarehouse();
  const [status, setStatus] = useState<Status>("ACTIVE");
  const [searchInput, setSearchInput] = useState(params.get("search") ?? "");
  const [search, setSearch] = useState(params.get("search") ?? "");

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const list = useLoad<CaseList>(() => whGet<CaseList>("cases", { siteId, search, status }), [siteId, search, status], { enabled: Boolean(siteId) });
  useStockChanged(() => void list.reload());

  // A box label opens the box; an article barcode or a place filters the list.
  const flow = useScanFlow(async (code) => {
    const res = await whGet<ScanResolution>("scan", { code }, { timeoutMs: SCAN_TIMEOUT_MS });
    const boxCode = caseCodeOf(res);
    if (boxCode) {
      router.push(caseHref(boxCode));
      return;
    }
    if (res.kind === "GTIN") {
      setSearchInput(res.resolution.gtin);
      flow.notify("info", `Boîtes de l'article ${res.resolution.gtin}`, "Aucune ? « Nouvelle boîte » pour en créer une.");
      return;
    }
    if (res.kind === "LOCATION") {
      setSearchInput(res.location.shortCode);
      flow.notify("info", `Boîtes sur ${res.location.shortCode}`);
      return;
    }
    if (res.kind === "EMPTY") return;
    flow.notify("error", "Ce n'est pas l'étiquette d'une boîte.", "hint" in res ? res.hint : `Code lu : ${code}`);
  });

  const rows = list.data?.rows ?? [];
  const totals = list.data?.totals;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Boîtes"
        subtitle="Une boîte posée sur une place, toujours le même article dedans, une seule étiquette. Scannez-la pour savoir combien il en reste."
        actions={
          <Btn variant="primary" size="lg" disabled={readOnly} onClick={() => router.push("/warehouse/boites/nouvelle")}>
            Nouvelle boîte
          </Btn>
        }
      />

      <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <ScanInput prompt="Scannez l'étiquette d'une boîte" busy={flow.busy} onScan={flow.submit} hint="La boîte s'ouvre : ajouter, retirer, compter, déplacer. Un code-barres d'article ou une place filtre la liste." />
        <div className="mt-3">
          <FeedbackBanner feedback={flow.feedback} />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <KpiTile label={status === "RETIRED" ? "Boîtes retirées" : "Boîtes"} value={totals?.boxes ?? "—"} />
        <KpiTile label="Pièces dans les boîtes" value={totals?.pieces ?? "—"} />
        <KpiTile label="Boîtes vides" value={totals?.empty ?? "—"} tone={totals?.empty ? "amber" : undefined} sub="À remplir ou à retirer" />
      </div>

      <Card
        title="Liste"
        subtitle="Dans l'ordre de passage des places."
        actions={
          <>
            <input value={searchInput} onChange={(e) => setSearchInput(e.target.value)} placeholder="Code, article, place, code-barres" className={inputCls + " w-64"} aria-label="Chercher une boîte" />
            <Segmented<Status>
              value={status}
              onChange={setStatus}
              options={[
                { value: "ACTIVE", label: "En service" },
                { value: "RETIRED", label: "Retirées" },
                { value: "ALL", label: "Toutes" },
              ]}
            />
          </>
        }
        flush
      >
        <ErrorNote error={list.error} onRetry={() => void list.reload()} className="m-3" />
        {!list.data && list.loading ? (
          <Loading />
        ) : rows.length === 0 ? (
          <EmptyState title={search ? "Aucune boîte pour cette recherche" : "Aucune boîte"}>
            Une boîte se crée une fois (« Nouvelle boîte ») : elle reçoit son étiquette et sa place, puis on la remplit et on la vide en la scannant.
          </EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>Boîte</Th>
                  <Th>Article</Th>
                  <Th>Place</Th>
                  <Th className="text-right">Dans la boîte</Th>
                  <Th>Propriétaire</Th>
                  <Th>Dernier geste</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={rowCls + " cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60"} onClick={() => router.push(caseHref(r.code))}>
                    <Td>
                      <Link href={caseHref(r.code)} className="font-mono text-sm font-semibold text-[#0A7A2C] underline-offset-2 hover:underline dark:text-emerald-400" onClick={(e) => e.stopPropagation()}>
                        {r.code}
                      </Link>
                      {r.status === "RETIRED" ? <Chip className="ml-2">Retirée</Chip> : r.inBox === 0 ? <Chip tone="amber" className="ml-2">Vide</Chip> : null}
                    </Td>
                    <Td>
                      <div className="flex items-center gap-3">
                        <Thumb src={r.itemImageUrl} size={40} />
                        <div className="min-w-0">
                          <div className="truncate font-medium text-slate-900 dark:text-slate-100">{itemTitle(r.itemBrand, r.itemName)}</div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {r.itemSizeLabel ? `Taille ${r.itemSizeLabel}` : null}
                            {r.itemStyleCode ? <span className="ml-2 font-mono">{r.itemStyleCode}</span> : null}
                          </div>
                        </div>
                      </div>
                    </Td>
                    <Td>
                      <div className="font-mono font-semibold">{r.locationShortCode ?? "—"}</div>
                      {r.locationKind && r.locationKind !== "LEVEL" ? <div className="text-xs text-slate-500">{LOCATION_KIND_LABELS[r.locationKind] ?? r.locationKind}</div> : null}
                    </Td>
                    <Td className="text-right">
                      <div className="text-2xl font-bold tabular-nums text-slate-900 dark:text-slate-100">{r.inBox}</div>
                      {r.reserved || r.elsewhere ? (
                        <div className="text-xs text-slate-500">
                          {r.reserved ? `${r.reserved} réservée${r.reserved > 1 ? "s" : ""}` : ""}
                          {r.reserved && r.elsewhere ? " · " : ""}
                          {r.elsewhere ? `${r.elsewhere} ailleurs` : ""}
                        </div>
                      ) : null}
                    </Td>
                    <Td>
                      <OwnerChip ownerKind={r.ownerKind} ownerName={r.ownerName} />
                    </Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">{fmtAge(r.lastEventAt ?? r.updatedAt)}</Td>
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

export default function BoxesPage() {
  return (
    <Suspense fallback={<Loading />}>
      <BoxesInner />
    </Suspense>
  );
}
