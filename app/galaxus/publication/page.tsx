"use client";

import { useEffect, useState } from "react";

type Summary = {
  errorRows: number;
  distinctProviderKeys: number;
  distinctGtins: number;
  byCode: Record<string, number>;
  bySupplierCode: Record<string, Record<string, number>>;
  keysBySupplier: Record<string, number>;
  topTitles: Array<[string, number]>;
  titleCode: Record<string, string>;
  delta: {
    previousCount: number;
    currentCount: number;
    newCount: number;
    resolvedCount: number;
    persistentCount: number;
    previousReportDate: string | null;
    newBySupplier: Record<string, number>;
    resolvedBySupplier: Record<string, number>;
  } | null;
  deltaSkippedReason?: string;
};

type Overview = {
  ok: boolean;
  error?: string;
  report: { fileName: string; reportDate: string | null; fetchedAt: string; rowCount: number; rowsStored: boolean; ageDays: number | null } | null;
  summary: Summary | null;
  history: Array<{ fileName: string; reportDate: string | null; rowCount: number; keys: number; rowsStored: boolean; newKeys: number | null; resolvedKeys: number | null }>;
  snapshot: { stockRows: number; offerRows: number; rebuiltAt: string | null } | null;
  sentVsReported: { reportedKeys: number; inOfferSnapshot: number; inStockSnapshot: number; sentWithStock: number; notInSnapshots: number } | null;
};

type Hit = {
  providerKey: string;
  gtin: string | null;
  productName: string | null;
  errors: Array<{ errorTitle: string; errorCode: string; actionType: string | null; feedField: string | null; errorValue: string | null; failureDate: string | null }>;
  sent: { inOffer: boolean; price: number | null; stock: number | null } | null;
  localGate: { verdict: string; structurallyValid: boolean | null; gs1Restricted: string | null; todo: string };
};

const nf = (n: number | null | undefined) => (n === null || n === undefined ? "-" : n.toLocaleString("fr-CH"));

function Card({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="border rounded bg-white px-3 py-2 min-w-[150px]">
      <div className="text-xs text-gray-500">{label}</div>
      <div className="text-xl font-semibold">{value}</div>
      {hint && <div className="text-[11px] text-gray-400">{hint}</div>}
    </div>
  );
}

export default function GalaxusPublicationPage() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searchNote, setSearchNote] = useState<string | null>(null);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/galaxus/publication", { cache: "no-store" });
      const json = (await res.json()) as Overview;
      if (!res.ok || !json.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setData(json);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const search = async () => {
    if (!q.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/galaxus/publication?q=${encodeURIComponent(q.trim())}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setHits(json.hits ?? []);
      setSearchNote(json.note ?? null);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const s = data?.summary ?? null;
  const codes = s ? Object.entries(s.byCode).sort((a, b) => b[1] - a[1]).map(([c]) => c) : [];
  const suppliers = s
    ? Object.entries(s.bySupplierCode)
        .map(([sup, m]) => ({ sup, m, total: Object.values(m).reduce((a, b) => a + b, 0) }))
        .sort((a, b) => b.total - a.total)
    : [];
  const stale = (data?.report?.ageDays ?? 0) > 8;
  const v = data?.sentVsReported;

  return (
    <div className="p-6 space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Publication Galaxus</h1>
        <p className="text-sm text-gray-500">
          Ce que Galaxus REFUSE de publier (export portail « Assortment errors »). « Uploadé » = SFTP OK, pas « en ligne ». Le rapport ne liste que les
          produits en erreur: absent du rapport ne prouve pas qu&apos;il est en ligne. Import:{" "}
          <code>npx tsx scripts/galaxus-portal-report-import.ts</code>.
        </p>
      </div>

      {error && <div className="text-sm text-red-600">{error}</div>}
      <button className="px-3 py-2 rounded bg-gray-200 text-sm" onClick={load} disabled={busy}>
        {busy ? "Chargement…" : "Rafraîchir"}
      </button>

      {data && !data.report && <div className="text-sm text-gray-600">Aucun rapport importé. Lancer le script d&apos;import (voir docs/galaxus-publication-audit.md).</div>}

      {data?.report && s && (
        <>
          <div className={`text-sm ${stale ? "text-red-600" : "text-gray-700"}`}>
            Dernier rapport: <b>{data.report.fileName}</b> — {data.report.reportDate ? new Date(data.report.reportDate).toLocaleString("fr-CH") : "?"}
            {data.report.ageDays !== null && ` (il y a ${data.report.ageDays} j)`}
            {stale && " — PÉRIMÉ: réimporter un export frais"}
          </div>

          <div className="flex flex-wrap gap-3">
            <Card label="Lignes d'erreur" value={nf(s.errorRows)} hint="limite export Excel: 150 000" />
            <Card label="Produits en erreur" value={nf(s.distinctProviderKeys)} hint={`${nf(s.distinctGtins)} GTIN`} />
            {v && <Card label="… dans nos snapshots (envoyés)" value={nf(v.inOfferSnapshot)} hint={`sur ${nf(v.reportedKeys)} rapportés`} />}
            {v && <Card label="… envoyés avec stock > 0" value={nf(v.sentWithStock)} hint="vrais bloqueurs" />}
            {v && <Card label="… absents de nos snapshots" value={nf(v.notInSnapshots)} hint="erreurs périmées" />}
            {data.snapshot && <Card label="Snapshot offre / stock" value={`${nf(data.snapshot.offerRows)} / ${nf(data.snapshot.stockRows)}`} hint="lignes envoyées" />}
          </div>
          {!v && <div className="text-xs text-gray-500">Compteurs envoyé vs rapporté: lignes du dernier rapport non stockées (réimporter avec --rows=all).</div>}

          <section className="space-y-2">
            <h2 className="font-semibold">Fournisseur × type d&apos;erreur (lignes)</h2>
            <div className="overflow-auto border rounded bg-white">
              <table className="min-w-full text-xs">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="px-2 py-1 text-left">Fournisseur</th>
                    <th className="px-2 py-1 text-right">Produits</th>
                    <th className="px-2 py-1 text-right">Lignes</th>
                    {codes.map((c) => (
                      <th key={c} className="px-2 py-1 text-right whitespace-nowrap">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {suppliers.map(({ sup, m, total }) => (
                    <tr key={sup} className="border-t">
                      <td className="px-2 py-1 font-medium">{sup}</td>
                      <td className="px-2 py-1 text-right">{nf(s.keysBySupplier[sup])}</td>
                      <td className="px-2 py-1 text-right">{nf(total)}</td>
                      {codes.map((c) => (
                        <td key={c} className="px-2 py-1 text-right">
                          {m[c] ? nf(m[c]) : <span className="text-gray-300">.</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                  <tr className="border-t bg-gray-50 font-semibold">
                    <td className="px-2 py-1">Total</td>
                    <td className="px-2 py-1 text-right">{nf(s.distinctProviderKeys)}</td>
                    <td className="px-2 py-1 text-right">{nf(s.errorRows)}</td>
                    {codes.map((c) => (
                      <td key={c} className="px-2 py-1 text-right">
                        {nf(s.byCode[c])}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid gap-5 lg:grid-cols-2">
            <section className="space-y-2">
              <h2 className="font-semibold">Top titres d&apos;erreur</h2>
              <div className="overflow-auto border rounded bg-white">
                <table className="min-w-full text-xs">
                  <tbody>
                    {s.topTitles.slice(0, 20).map(([title, n]) => (
                      <tr key={title} className="border-t first:border-t-0">
                        <td className="px-2 py-1 text-right w-20">{nf(n)}</td>
                        <td className="px-2 py-1 w-40 text-gray-500">{s.titleCode[title] ?? "?"}</td>
                        <td className="px-2 py-1">{title}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="space-y-2">
              <h2 className="font-semibold">Delta vs rapport précédent</h2>
              {s.delta ? (
                <div className="border rounded bg-white p-3 text-sm space-y-1">
                  <div>
                    {nf(s.delta.previousCount)} → {nf(s.delta.currentCount)} produits en erreur
                    {s.delta.previousReportDate && ` (précédent ${new Date(s.delta.previousReportDate).toLocaleDateString("fr-CH")})`}
                  </div>
                  <div>
                    Nouveaux: <b>{nf(s.delta.newCount)}</b> · Résolus (erreur disparue): <b>{nf(s.delta.resolvedCount)}</b> · Persistants: {nf(s.delta.persistentCount)}
                  </div>
                  <div className="text-xs text-gray-500">nouveaux par fournisseur: {JSON.stringify(s.delta.newBySupplier)}</div>
                  <div className="text-xs text-gray-500">résolus par fournisseur: {JSON.stringify(s.delta.resolvedBySupplier)}</div>
                  <div className="text-xs text-gray-400">« Résolu » = plus dans le rapport (corrigé, retiré du flux, ou hors période). Pas une preuve de mise en ligne.</div>
                </div>
              ) : (
                <div className="text-sm text-gray-500">Delta indisponible ({s.deltaSkippedReason ?? "pas de rapport précédent"}).</div>
              )}
            </section>
          </div>
        </>
      )}

      <section className="space-y-2">
        <h2 className="font-semibold">Recherche GTIN / ProviderKey</h2>
        <div className="flex gap-2">
          <input
            className="px-2 py-2 border rounded text-sm w-72"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && search()}
            placeholder="198480965312 ou STX_198480965312"
          />
          <button className="px-3 py-2 rounded bg-gray-200 text-sm" onClick={search} disabled={busy}>
            Chercher
          </button>
        </div>
        {hits && hits.length === 0 && <div className="text-sm text-gray-600">{searchNote ?? "Aucun résultat."}</div>}
        {hits?.map((h) => (
          <div key={h.providerKey} className="border rounded bg-white p-3 text-sm space-y-2">
            <div>
              <b>{h.providerKey}</b> · GTIN {h.gtin ?? "?"} {h.productName && <span className="text-gray-500">· {h.productName}</span>}
            </div>
            <div className="text-xs text-gray-600">
              Envoyé (snapshots): {h.sent ? `offre ${h.sent.inOffer ? "oui" : "non"}, prix ${h.sent.price ?? "-"}, stock ${h.sent.stock ?? "-"}` : "inconnu"}
            </div>
            <table className="min-w-full text-xs">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-2 py-1 text-left">Code</th>
                  <th className="px-2 py-1 text-left">Titre</th>
                  <th className="px-2 py-1 text-left">Action</th>
                  <th className="px-2 py-1 text-left">Champ feed</th>
                  <th className="px-2 py-1 text-left">Valeur</th>
                  <th className="px-2 py-1 text-left">Date</th>
                </tr>
              </thead>
              <tbody>
                {h.errors.map((e, i) => (
                  <tr key={i} className="border-t">
                    <td className="px-2 py-1">{e.errorCode}</td>
                    <td className="px-2 py-1">{e.errorTitle}</td>
                    <td className="px-2 py-1">{e.actionType ?? ""}</td>
                    <td className="px-2 py-1">{e.feedField ?? ""}</td>
                    <td className="px-2 py-1">{e.errorValue ?? ""}</td>
                    <td className="px-2 py-1">{e.failureDate ? new Date(e.failureDate).toLocaleDateString("fr-CH") : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="text-xs">
              Porte locale GTIN: {h.localGate.verdict} <span className="text-gray-400">({h.localGate.todo})</span>
            </div>
          </div>
        ))}
      </section>

      {data && data.history.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-semibold">Historique des rapports</h2>
          <div className="overflow-auto border rounded bg-white">
            <table className="min-w-full text-xs">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-2 py-1 text-left">Fichier</th>
                  <th className="px-2 py-1 text-right">Lignes</th>
                  <th className="px-2 py-1 text-right">Produits</th>
                  <th className="px-2 py-1 text-right">Nouveaux</th>
                  <th className="px-2 py-1 text-right">Résolus</th>
                  <th className="px-2 py-1 text-left">Détail</th>
                </tr>
              </thead>
              <tbody>
                {data.history.map((h) => (
                  <tr key={h.fileName} className="border-t">
                    <td className="px-2 py-1">{h.fileName}</td>
                    <td className="px-2 py-1 text-right">{nf(h.rowCount)}</td>
                    <td className="px-2 py-1 text-right">{nf(h.keys)}</td>
                    <td className="px-2 py-1 text-right">{nf(h.newKeys)}</td>
                    <td className="px-2 py-1 text-right">{nf(h.resolvedKeys)}</td>
                    <td className="px-2 py-1">{h.rowsStored ? "lignes" : "résumé"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
