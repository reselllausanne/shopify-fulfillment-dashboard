"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

type OrderListItem = {
  id: string;
  galaxusOrderId: string;
  orderNumber?: string | null;
  orderDate: string;
  deliveryType: string | null;
  ordrSentAt?: string | null;
};

type EdiFileRow = {
  id: string;
  direction: string;
  docType: string;
  orderId: string | null;
  orderRef: string | null;
  shipmentId: string | null;
  filename: string;
  status: string;
  errorMessage: string | null;
  createdAt: string;
  processedAt: string | null;
};

type OutDocType = "ORDR" | "DELR" | "INVO";
type DocCellStatus = "missing" | "uploaded" | "error";

const OUT_DOC_TYPES: OutDocType[] = ["ORDR", "DELR", "INVO"];

function formatWhen(iso: string | undefined | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function orderDeskHref(order: OrderListItem): string | null {
  if (!order.id) return null;
  if (order.deliveryType === "direct_delivery") {
    return `/galaxus/direct-delivery?orderId=${encodeURIComponent(order.id)}`;
  }
  return `/galaxus/warehouse?orderId=${encodeURIComponent(order.id)}`;
}

async function fetchAllEdiFilePages(query: Record<string, string>): Promise<EdiFileRow[]> {
  const limit = 500;
  const merged: EdiFileRow[] = [];
  let offset = 0;
  for (;;) {
    const params = new URLSearchParams({ ...query, limit: String(limit), offset: String(offset) });
    const res = await fetch(`/api/galaxus/edi/files?${params.toString()}`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error ?? "Failed to load EDI files");
    }
    merged.push(...(Array.isArray(data.items) ? (data.items as EdiFileRow[]) : []));
    const nextOffset = data.nextOffset as number | null | undefined;
    if (nextOffset == null) break;
    offset = nextOffset;
  }
  return merged;
}

function cellStatusForOrder(files: EdiFileRow[], orderId: string, docType: OutDocType): DocCellStatus {
  const rows = files.filter(
    (f) => f.orderId === orderId && f.direction === "OUT" && f.docType === docType
  );
  if (rows.length === 0) return "missing";
  if (rows.some((r) => r.status === "uploaded")) return "uploaded";
  if (rows.some((r) => r.status === "error")) return "error";
  return "missing";
}

function statusBadge(status: DocCellStatus): string {
  switch (status) {
    case "uploaded":
      return "bg-emerald-100 text-emerald-900";
    case "error":
      return "bg-red-100 text-red-900";
    default:
      return "bg-gray-100 text-gray-600";
  }
}

export default function GalaxusEdiPage() {
  const [orders, setOrders] = useState<OrderListItem[]>([]);
  const [outFiles, setOutFiles] = useState<EdiFileRow[]>([]);
  const [rawFiles, setRawFiles] = useState<EdiFileRow[]>([]);
  const [rawTotal, setRawTotal] = useState(0);

  const [loadingOrders, setLoadingOrders] = useState(Boolean(1));
  const [loadingOut, setLoadingOut] = useState(Boolean(1));
  const [loadingRaw, setLoadingRaw] = useState(Boolean(1));

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [opsLog, setOpsLog] = useState<string | null>(null);

  const [selectedOrderId, setSelectedOrderId] = useState<string>("");
  const [resendTypes, setResendTypes] = useState<Record<OutDocType, boolean>>({
    ORDR: Boolean(1),
    DELR: Boolean(0),
    INVO: Boolean(0),
  });
  const [resendForce, setResendForce] = useState(Boolean(0));

  const [filterDirection, setFilterDirection] = useState("");
  const [filterDocType, setFilterDocType] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterSearch, setFilterSearch] = useState("");
  const [rawOffset, setRawOffset] = useState(0);
  const rawLimit = 100;

  const loadOrders = useCallback(async () => {
    setLoadingOrders(Boolean(1));
    setError(null);
    try {
      const pageLimit = 100;
      const allItems: OrderListItem[] = [];
      let offset = 0;
      let nextOffset: number | null = 0;
      while (nextOffset !== null) {
        const params = new URLSearchParams({
          view: "active",
          limit: String(pageLimit),
          offset: String(offset),
          sort: "orderdate",
          includeInvoice: "0",
          includeLinked: "0",
          includeWarehouse: "0",
        });
        const res = await fetch(`/api/galaxus/orders?${params.toString()}`, { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) throw new Error(data?.error ?? "Failed to load orders");
        const page = Array.isArray(data.items) ? (data.items as OrderListItem[]) : [];
        allItems.push(...page);
        nextOffset = typeof data.nextOffset === "number" ? data.nextOffset : null;
        if (nextOffset === null) break;
        offset = nextOffset;
      }
      setOrders(allItems);
      setSelectedOrderId((prev) => prev || allItems[0]?.id || "");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load orders");
    } finally {
      setLoadingOrders(Boolean(0));
    }
  }, []);

  const loadOutMatrixFiles = useCallback(async () => {
    setLoadingOut(Boolean(1));
    try {
      const base = { direction: "OUT" };
      const [ordr, delr, invo] = await Promise.all([
        fetchAllEdiFilePages({ ...base, docType: "ORDR" }),
        fetchAllEdiFilePages({ ...base, docType: "DELR" }),
        fetchAllEdiFilePages({ ...base, docType: "INVO" }),
      ]);
      setOutFiles([...ordr, ...delr, ...invo]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load OUT documents");
    } finally {
      setLoadingOut(Boolean(0));
    }
  }, []);

  const loadRawFiles = useCallback(async (opts?: { offset?: number }) => {
    setLoadingRaw(Boolean(1));
    const offset = opts?.offset ?? rawOffset;
    try {
      const params = new URLSearchParams();
      params.set("limit", String(rawLimit));
      params.set("offset", String(offset));
      if (filterDirection) params.set("direction", filterDirection);
      if (filterDocType) params.set("docType", filterDocType);
      if (filterStatus) params.set("status", filterStatus);
      if (filterSearch.trim()) params.set("q", filterSearch.trim());
      const res = await fetch(`/api/galaxus/edi/files?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? "Failed to load EDI files");
      setRawFiles(Array.isArray(data.items) ? (data.items as EdiFileRow[]) : []);
      setRawTotal(typeof data.total === "number" ? data.total : 0);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load file list");
    } finally {
      setLoadingRaw(Boolean(0));
    }
  }, [filterDirection, filterDocType, filterStatus, filterSearch, rawOffset]);

  useEffect(() => {
    void loadOrders();
    void loadOutMatrixFiles();
  }, [loadOrders, loadOutMatrixFiles]);

  useEffect(() => {
    void loadRawFiles();
  }, [loadRawFiles]);

  const matrixRows = useMemo(() => {
    return orders.map((order) => ({
      order,
      ordr: cellStatusForOrder(outFiles, order.id, "ORDR"),
      delr: cellStatusForOrder(outFiles, order.id, "DELR"),
      invo: cellStatusForOrder(outFiles, order.id, "INVO"),
    }));
  }, [orders, outFiles]);

  const selectedOrder = useMemo(
    () => orders.find((o) => o.id === selectedOrderId) ?? null,
    [orders, selectedOrderId]
  );

  const refreshSftp = async () => {
    setBusy("poll");
    setError(null);
    setOpsLog(null);
    try {
      const res = await fetch("/api/galaxus/edi/poll", { method: "POST", cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error ?? `SFTP poll failed (${res.status})`);
      }
      setOpsLog(JSON.stringify(data, null, 2));
      await Promise.all([loadOrders(), loadOutMatrixFiles(), loadRawFiles()]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "SFTP poll failed");
    } finally {
      setBusy(null);
    }
  };

  const resendDocs = async () => {
    if (!selectedOrderId) {
      setError("Select an order first.");
      return;
    }
    const types = OUT_DOC_TYPES.filter((t) => resendTypes[t]);
    if (types.length === 0) {
      setError("Pick at least one document type to send.");
      return;
    }

    const hasUploadedSelected = types.some(
      (t) => cellStatusForOrder(outFiles, selectedOrderId, t) === "uploaded"
    );
    if (resendForce && hasUploadedSelected) {
      const ok = window.confirm(
        "Re-send EDI with force?\n\n" +
          "Galaxus may already have these files. Only continue if you know the remote copy failed or was removed.\n\nContinue?"
      );
      if (!ok) return;
    }

    setBusy("send");
    setError(null);
    setOpsLog(null);
    try {
      const res = await fetch("/api/galaxus/edi/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: selectedOrderId,
          types,
          force: resendForce,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? "EDI send failed");
      setOpsLog(JSON.stringify(data, null, 2));
      await Promise.all([loadOutMatrixFiles(), loadRawFiles()]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "EDI send failed");
    } finally {
      setBusy(null);
    }
  };

  const applyRawFilters = () => {
    setRawOffset(0);
    void loadRawFiles({ offset: 0 });
  };

  return (
    <main className="p-6 space-y-4 max-w-6xl">
      <div>
        <h1 className="text-2xl font-semibold">Galaxus EDI</h1>
        <p className="text-sm text-gray-600">
          Suivi des fichiers OpenTrans en base, poll SFTP entrant, renvoi ORDR / DELR / INVO.
        </p>
      </div>

      <section className="border rounded bg-amber-50 border-amber-200 p-4 text-sm text-amber-950 space-y-2">
        <div className="font-medium text-amber-950">Partner Integration Tests (PIT)</div>
        <p>
          Les commandes de test Galaxus dans le dossier SFTP <strong>Test</strong> se traitent avec le script{" "}
          <code className="text-xs bg-white px-1 rounded">scripts/galaxus-edi-pit.ts</code> dans le worker EDI (pas
          d&apos;écriture DB, inbox laissée en place). DELR avant INVO sur l&apos;outbox test. Rapport Galaxus par mail
          ~15&nbsp;min. Cette page ne lance pas le PIT.
        </p>
      </section>

      <section className="border rounded bg-white p-4 space-y-3">
        <div className="flex flex-wrap gap-2 items-center">
          <button
            type="button"
            className="px-3 py-2 rounded bg-gray-900 text-white text-sm disabled:opacity-50"
            onClick={() => void refreshSftp()}
            disabled={busy !== null}
          >
            {busy === "poll" ? "Rafraîchissement SFTP…" : "Rafraîchir SFTP"}
          </button>
          <a href="/galaxus/invoices" className="px-3 py-2 rounded bg-gray-100 text-sm">
            Centre factures
          </a>
          <a href="/galaxus/warehouse" className="px-3 py-2 rounded bg-gray-100 text-sm">
            Entrepôt Galaxus
          </a>
          <span className="text-xs text-gray-500">
            {loadingOrders || loadingOut ? "Chargement…" : `${orders.length} commandes actives`}
          </span>
        </div>
        {error ? <div className="text-sm text-red-700 border border-red-200 bg-red-50 rounded p-2">{error}</div> : null}
        {opsLog ? (
          <pre className="text-[11px] bg-gray-50 border rounded p-2 overflow-auto max-h-48">{opsLog}</pre>
        ) : null}
      </section>

      <section className="border rounded bg-white p-4 space-y-3 overflow-x-auto">
        <h2 className="font-medium text-sm">Commandes récentes — documents OUT</h2>
        <table className="w-full text-xs border-collapse min-w-[640px]">
          <thead>
            <tr className="border-b text-left text-gray-600">
              <th className="py-2 pr-2">Commande</th>
              <th className="py-2 pr-2">Date</th>
              <th className="py-2 pr-2">Parcours</th>
              <th className="py-2 pr-2 text-center">ORDR</th>
              <th className="py-2 pr-2 text-center">DELR</th>
              <th className="py-2 pr-2 text-center">INVO</th>
              <th className="py-2">Fiche</th>
            </tr>
          </thead>
          <tbody>
            {matrixRows.map(({ order, ordr, delr, invo }) => {
              const href = orderDeskHref(order);
              const selected = order.id === selectedOrderId;
              return (
                <tr
                  key={order.id}
                  className={`border-b cursor-pointer ${selected ? "bg-indigo-50" : "hover:bg-gray-50"}`}
                  onClick={() => setSelectedOrderId(order.id)}
                >
                  <td className="py-2 pr-2 font-medium">{order.galaxusOrderId}</td>
                  <td className="py-2 pr-2 text-gray-600">{formatWhen(order.orderDate)}</td>
                  <td className="py-2 pr-2 text-gray-600">{order.deliveryType ?? "—"}</td>
                  <td className="py-2 pr-2 text-center">
                    <span className={`inline-block px-2 py-0.5 rounded ${statusBadge(ordr)}`}>{ordr}</span>
                  </td>
                  <td className="py-2 pr-2 text-center">
                    <span className={`inline-block px-2 py-0.5 rounded ${statusBadge(delr)}`}>{delr}</span>
                  </td>
                  <td className="py-2 pr-2 text-center">
                    <span className={`inline-block px-2 py-0.5 rounded ${statusBadge(invo)}`}>{invo}</span>
                  </td>
                  <td className="py-2" onClick={(e) => e.stopPropagation()}>
                    {href ? (
                      <Link href={href} className="text-indigo-700 underline">
                        Ouvrir
                      </Link>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {matrixRows.length === 0 && !loadingOrders ? (
          <p className="text-sm text-gray-500">Aucune commande active.</p>
        ) : null}
      </section>

      <section className="border rounded bg-slate-50 border-slate-200 p-4 space-y-3 text-sm">
        <h2 className="font-medium">Renvoyer des documents</h2>
        <p className="text-gray-600 text-xs">
          Sélectionne une ligne ci-dessus. Coche <strong>Force</strong> seulement pour un renvoi après échec ou fichier
          retiré côté Galaxus (même principe que les écrans expéditions / commandes).
        </p>
        <div className="flex flex-wrap gap-4 items-center">
          <span className="text-gray-700">
            Commande : <strong>{selectedOrder?.galaxusOrderId ?? "—"}</strong>
          </span>
          {OUT_DOC_TYPES.map((t) => (
            <label key={t} className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={resendTypes[t]}
                onChange={(e) => setResendTypes((prev) => ({ ...prev, [t]: e.target.checked }))}
              />
              {t}
            </label>
          ))}
          <label className="flex items-center gap-1.5 text-xs text-amber-900">
            <input
              type="checkbox"
              checked={resendForce}
              onChange={(e) => setResendForce(e.target.checked)}
            />
            Force
          </label>
          <button
            type="button"
            className="px-3 py-2 rounded bg-indigo-700 text-white text-sm disabled:opacity-50"
            disabled={busy !== null || !selectedOrderId}
            onClick={() => void resendDocs()}
          >
            {busy === "send" ? "Envoi…" : "Renvoyer vers Galaxus"}
          </button>
        </div>
      </section>

      <section className="border rounded bg-white p-4 space-y-3">
        <h2 className="font-medium text-sm">Fichiers EDI en base</h2>
        <div className="flex flex-wrap gap-2 items-end text-xs">
          <label className="flex flex-col gap-0.5">
            Direction
            <select
              className="border rounded px-2 py-1"
              value={filterDirection}
              onChange={(e) => setFilterDirection(e.target.value)}
            >
              <option value="">Toutes</option>
              <option value="IN">IN</option>
              <option value="OUT">OUT</option>
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            Type
            <select
              className="border rounded px-2 py-1"
              value={filterDocType}
              onChange={(e) => setFilterDocType(e.target.value)}
            >
              <option value="">Tous</option>
              {["ORDP", "ORDR", "DELR", "INVO", "CANP", "CANR", "EOLN", "EXPINV"].map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            Statut
            <input
              className="border rounded px-2 py-1 w-28"
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              placeholder="uploaded…"
            />
          </label>
          <label className="flex flex-col gap-0.5 min-w-[160px]">
            Recherche
            <input
              className="border rounded px-2 py-1"
              value={filterSearch}
              onChange={(e) => setFilterSearch(e.target.value)}
              placeholder="orderRef ou orderId"
            />
          </label>
          <button
            type="button"
            className="px-3 py-1.5 rounded bg-gray-800 text-white"
            onClick={() => applyRawFilters()}
          >
            Filtrer
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[720px]">
            <thead>
              <tr className="border-b text-left text-gray-600">
                <th className="py-1 pr-2">Créé</th>
                <th className="py-1 pr-2">IN/OUT</th>
                <th className="py-1 pr-2">Type</th>
                <th className="py-1 pr-2">Statut</th>
                <th className="py-1 pr-2">orderRef</th>
                <th className="py-1 pr-2">Fichier</th>
                <th className="py-1">Erreur</th>
              </tr>
            </thead>
            <tbody>
              {rawFiles.map((f) => (
                <tr key={f.id} className="border-b hover:bg-gray-50">
                  <td className="py-1 pr-2 whitespace-nowrap">{formatWhen(f.createdAt)}</td>
                  <td className="py-1 pr-2">{f.direction}</td>
                  <td className="py-1 pr-2">{f.docType}</td>
                  <td className="py-1 pr-2">{f.status}</td>
                  <td className="py-1 pr-2">{f.orderRef ?? f.orderId ?? "—"}</td>
                  <td className="py-1 pr-2 font-mono text-[10px] max-w-[200px] truncate" title={f.filename}>
                    {f.filename}
                  </td>
                  <td className="py-1 text-red-700 max-w-[200px] truncate" title={f.errorMessage ?? ""}>
                    {f.errorMessage ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {loadingRaw ? <p className="text-xs text-gray-500">Chargement fichiers…</p> : null}
        {!loadingRaw && rawFiles.length === 0 ? (
          <p className="text-sm text-gray-500">Aucun fichier pour ces filtres.</p>
        ) : null}
        <div className="flex items-center gap-2 text-xs text-gray-600">
          <span>
            {rawTotal} fichier{rawTotal !== 1 ? "s" : ""} · page {Math.floor(rawOffset / rawLimit) + 1}
          </span>
          <button
            type="button"
            className="px-2 py-1 border rounded disabled:opacity-40"
            disabled={rawOffset <= 0 || loadingRaw}
            onClick={() => setRawOffset((o) => Math.max(0, o - rawLimit))}
          >
            Précédent
          </button>
          <button
            type="button"
            className="px-2 py-1 border rounded disabled:opacity-40"
            disabled={rawOffset + rawLimit >= rawTotal || loadingRaw}
            onClick={() => setRawOffset((o) => o + rawLimit)}
          >
            Suivant
          </button>
        </div>
      </section>
    </main>
  );
}