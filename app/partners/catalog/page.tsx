"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { calcSuggestedRetailFromStoredStxBuyPrice } from "@/galaxus/pricing/suggestedSellPrice";
import { PartnerProductDataModal } from "./PartnerProductDataModal";

type CatalogItem = {
  supplierVariantId: string;
  owned: boolean;
  displayProductName?: string | null;
  partnerKeyResolved?: string | null;
  partnerDisplayName?: string | null;
  kickdbProductName?: string | null;
  providerKey?: string | null;
  gtin?: string | null;
  supplierSku?: string | null;
  supplierBrand?: string | null;
  supplierProductName?: string | null;
  sizeRaw?: string | null;
  sizeNormalized?: string | null;
  price?: string | number | null;
  stock?: number | null;
  updatedAt?: string | null;
  leadTimeDays?: number | null;
  weightGrams?: number | null;
  images?: unknown | null;
  sourceImageUrl?: string | null;
  hostedImageUrl?: string | null;
  deliveryType?: string | null;
  /** Lowest `SupplierVariant.price` in DB for this GTIN, excluding this partner’s own ids. */
  referenceMinPriceChf?: number | null;
  referenceOfferCount?: number | null;
  channelStates?: {
    shopify?: {
      status?: string | null;
      lastError?: string | null;
    } | null;
    galaxus?: {
      status?: string | null;
      lastError?: string | null;
    } | null;
    decathlon?: {
      status?: string | null;
      lastError?: string | null;
    } | null;
  } | null;
};

type UpdatePayload = {
  supplierVariantId: string;
  price?: number | null;
  stock?: number | null;
};

function normalizeNumber(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return value.toString();
  return String(value);
}

function parseNumberOrNull(value: string): number | null {
  const trimmed = value.trim().replace(/\s/g, "").replace(",", ".");
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseIntOrNull(value: string): number | null {
  const trimmed = value.trim().replace(/\s/g, "");
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Sub-line under Price: lowest DB price for same GTIN (other suppliers) + delta vs your price. */
function PriceReferenceHint(props: { row: CatalogItem; priceFieldValue: string }) {
  const { row, priceFieldValue } = props;
  const ref = row.referenceMinPriceChf;
  const count = row.referenceOfferCount ?? 0;
  if (ref == null || !Number.isFinite(ref)) return null;

  const your =
    parseNumberOrNull(priceFieldValue) ??
    parseNumberOrNull(String(row.price ?? ""));

  let deltaEl: ReactNode = null;
  if (your != null && Number.isFinite(your)) {
    const d = your - ref;
    if (Math.abs(d) < 0.01) {
      deltaEl = <span className="text-slate-500">Égal au prix le plus bas ailleurs</span>;
    } else if (d > 0) {
      deltaEl = <span className="text-amber-800">+{d.toFixed(2)} CHF au-dessus du minimum</span>;
    } else {
      deltaEl = <span className="text-emerald-800">{d.toFixed(2)} CHF sous le minimum</span>;
    }
  }

  return (
    <div
      className="mt-1 max-w-[9rem] space-y-0.5 text-left text-[10px] leading-tight text-slate-500"
      title={`Prix le plus bas des autres fournisseurs pour le GTIN ${row.gtin ?? ""} (${count} offre(s))`}
    >
      <div>
        Min. ailleurs{" "}
        <span className="tabular-nums font-medium text-slate-700">{ref.toFixed(2)}</span>
        {count > 0 ? <span className="text-slate-400"> ({count})</span> : null}
      </div>
      {deltaEl}
    </div>
  );
}

function ChannelBadge(props: { label: string; state?: { status?: string | null; lastError?: string | null } | null }) {
  const { label, state } = props;
  const status = String(state?.status ?? "").trim().toUpperCase();
  const isError = status === "ERROR" || Boolean(state?.lastError);
  const isActive = status === "ACTIVE";
  const isSoldOut = status === "SOLD_OUT";
  const tone = isError
    ? "border-red-200 bg-red-50 text-red-700"
    : isActive
      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
      : isSoldOut
        ? "border-amber-200 bg-amber-50 text-amber-700"
        : "border-slate-200 bg-slate-50 text-slate-600";
  const short = status || "NONE";
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] ${tone}`}
      title={state?.lastError ? `${label}: ${short} — ${state.lastError}` : `${label}: ${short}`}
    >
      {label}:{short}
    </span>
  );
}

// --------------- Preflight checks ---------------

type PreflightIssue = { field: string; message: string };
type PreflightResult = { pass: boolean; issues: PreflightIssue[] };

function isGtinValid(gtin: string | null | undefined): boolean {
  const g = String(gtin ?? "").replace(/\D/g, "");
  return g.length === 13 || g.length === 12;
}

function hasImage(item: CatalogItem): boolean {
  if (item.hostedImageUrl) return true;
  if (item.sourceImageUrl) return true;
  const imgs = item.images;
  if (Array.isArray(imgs) && imgs.length > 0) return true;
  return false;
}

function preflightGalaxus(item: CatalogItem): PreflightResult {
  const issues: PreflightIssue[] = [];
  if (!isGtinValid(item.gtin)) issues.push({ field: "GTIN", message: "GTIN manquant ou invalide (12 ou 13 chiffres)" });
  const price = typeof item.price === "number" ? item.price : Number(item.price ?? 0);
  if (!price || price <= 0) issues.push({ field: "Prix", message: "Aucun prix" });
  const stock = Number(item.stock ?? 0);
  if (stock <= 0) issues.push({ field: "Stock", message: "Stock = 0" });
  if (!item.supplierBrand) issues.push({ field: "Marque", message: "Marque manquante" });
  if (!item.supplierProductName) issues.push({ field: "Nom", message: "Nom du produit manquant" });
  if (!hasImage(item)) issues.push({ field: "Image", message: "Aucune image" });
  if (!item.weightGrams || Number(item.weightGrams) <= 0) issues.push({ field: "Poids", message: "Poids (grammes) manquant : requis pour l'expédition Galaxus" });
  return { pass: issues.length === 0, issues };
}

function preflightDecathlon(item: CatalogItem): PreflightResult {
  const issues: PreflightIssue[] = [];
  if (!isGtinValid(item.gtin)) issues.push({ field: "GTIN", message: "GTIN manquant ou invalide" });
  const price = typeof item.price === "number" ? item.price : Number(item.price ?? 0);
  if (!price || price <= 0) issues.push({ field: "Prix", message: "Aucun prix" });
  const stock = Number(item.stock ?? 0);
  if (stock <= 0) issues.push({ field: "Stock", message: "Stock = 0" });
  const svId = String(item.supplierVariantId ?? "").toLowerCase();
  const isStx = svId.startsWith("stx_");
  if (isStx && price > 0) {
    const approxSell = calcSuggestedRetailFromStoredStxBuyPrice({
      storedBuyPriceChf: price,
      productName: item.supplierProductName ?? null,
      deliveryType: item.deliveryType ?? null,
    });
    if (approxSell != null && approxSell > 400) {
      issues.push({
        field: "Plafond de prix",
        message: `Prix de vente estimé ~${approxSell.toFixed(0)} CHF au-dessus du plafond Decathlon de 400 CHF`,
      });
    } else if (approxSell == null) {
      issues.push({
        field: "Plafond de prix",
        message: "Prix de vente estimé au-dessus du plafond Decathlon de 400 CHF",
      });
    }
  }
  return { pass: issues.length === 0, issues };
}

function PreflightBadge({ label, result, liveState }: {
  label: string;
  result: PreflightResult | null;
  liveState?: { status?: string | null; lastError?: string | null } | null;
}) {
  if (!result) {
    return (
      <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-400">
        {label}:?
      </span>
    );
  }
  const liveStatus = String(liveState?.status ?? "").trim().toUpperCase();
  const liveError = liveState?.lastError ?? null;
  const isLiveActive = liveStatus === "ACTIVE";
  const isLiveError = liveStatus === "ERROR" || Boolean(liveError);

  let tone = result.pass
    ? "border-emerald-200 bg-emerald-50 text-emerald-700"
    : "border-red-200 bg-red-50 text-red-700";

  // Override with live status if submitted
  if (isLiveActive && result.pass) tone = "border-emerald-300 bg-emerald-100 text-emerald-800";
  if (isLiveError) tone = "border-red-200 bg-red-50 text-red-700";

  const preflightSummary = result.pass
    ? "Tous les contrôles passent"
    : result.issues.map((i) => `✗ ${i.field}: ${i.message}`).join("\n");

  const liveSummary = isLiveActive
    ? `En ligne : ACTIF`
    : liveError
      ? `Erreur en ligne : ${liveError}`
      : liveStatus
        ? `En ligne : ${liveStatus}`
        : "Pas encore en ligne";

  const tooltip = [preflightSummary, liveSummary].filter(Boolean).join("\n---\n");
  const displayLabel = result.pass
    ? `${label}:${isLiveActive ? "ACTIF" : "PRÊT"}`
    : `${label}:ÉCHEC(${result.issues.length})`;

  return (
    <span
      className={`inline-flex cursor-default items-center rounded-full border px-2 py-0.5 text-[10px] ${tone}`}
      title={tooltip}
    >
      {displayLabel}
    </span>
  );
}

export default function PartnerCatalogPage() {
  const router = useRouter();
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [mineOnly, setMineOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [limit, setLimit] = useState(200);
  const [editPrice, setEditPrice] = useState<Record<string, string>>({});
  const [editStock, setEditStock] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [isNer, setIsNer] = useState(false);
  const [detailVariantId, setDetailVariantId] = useState<string | null>(null);
  const [galaxusFeedExcluded, setGalaxusFeedExcluded] = useState(false);

  useEffect(() => {
    const loadPartner = async () => {
      try {
        const res = await fetch("/api/partners/me", { cache: "no-store" });
        if (res.status === 401) {
          router.push("/partners/login");
          return;
        }
        const data = await res.json();
        if (data.ok && data.partner?.key) {
          setIsNer(String(data.partner.key) === "NER");
        }
      } catch {
        // ignore
      }
    };
    loadPartner();
  }, [router]);

  const loadItems = async (next = 0, mode: "replace" | "append" = "replace") => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      const appliedMineOnly = !isNer || mineOnly;
      if (appliedMineOnly) params.set("mine", "1");
      params.set("limit", String(limit));
      params.set("offset", String(next));
      const res = await fetch(`/api/partners/catalog/variants?${params.toString()}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error ?? "Chargement du catalogue impossible");
      setGalaxusFeedExcluded(Boolean(data.galaxusFeedExcludedForPartner));
      const incoming = Array.isArray(data.items) ? data.items : [];
      setItems((prev) => {
        if (mode === "replace") return incoming;
        const seen = new Set(prev.map((item) => item.supplierVariantId));
        const merged = [...prev];
        for (const item of incoming) {
          if (!seen.has(item.supplierVariantId)) merged.push(item);
        }
        return merged;
      });
      setNextOffset(data.nextOffset ?? null);
      setOffset(next);
      if (mode === "replace") {
        setEditPrice({});
        setEditStock({});
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Chargement du catalogue impossible");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadItems();
  }, [isNer]);

  const applySearch = () => loadItems(0, "replace");

  const applyUpdates = async (updates: UpdatePayload[]) => {
    if (updates.length === 0) return;
    const res = await fetch("/api/partners/catalog/variants", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updates }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error((data as { error?: string }).error ?? "Mise à jour impossible");
    }
    await loadItems(offset, "replace");
  };

  const saveInline = async (row: CatalogItem) => {
    if (!row.owned) return;
    setBusyId(row.supplierVariantId);
    setError(null);
    try {
      const id = row.supplierVariantId;
      const priceValue = editPrice[id] ?? String(row.price ?? "");
      const stockValue = editStock[id] ?? String(row.stock ?? "");
      const price = parseNumberOrNull(priceValue);
      const stock = parseIntOrNull(stockValue);
      if (price === null) throw new Error("Le prix doit être un nombre");
      if (stock === null) throw new Error("Le stock doit être un nombre");
      await applyUpdates([{ supplierVariantId: id, price, stock }]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Mise à jour impossible");
    } finally {
      setBusyId(null);
    }
  };

  const deleteRow = async (row: CatalogItem) => {
    if (!row.owned) return;
    if (!confirm(`Retirer ${row.supplierSku ?? row.supplierVariantId} ?`)) return;
    setBusyId(row.supplierVariantId);
    setError(null);
    try {
      const res = await fetch(`/api/partners/variants/${encodeURIComponent(row.supplierVariantId)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error ?? "Suppression impossible");
      await loadItems(offset);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Suppression impossible");
    } finally {
      setBusyId(null);
    }
  };

  const ownedCount = useMemo(() => items.filter((item) => item.owned).length, [items]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Catalogue et prix</h1>
          <p className="text-sm text-slate-500">
            {isNer
              ? "Parcourez tout le catalogue. Ouvrez « Fiche produit » pour le GTIN, les images et les champs Galaxus ; « Enregistrer » sur la ligne ne change que le prix et le stock."
              : "Vous voyez et modifiez uniquement vos propres produits (prix et stock)."}
          </p>
          {galaxusFeedExcluded ? (
            <p className="mt-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
              Vos produits ne sont pas publiés sur Galaxus pour le moment (réglage côté serveur). L'export Decathlon
              les reprend quand le GTIN, la marque, le prix et le stock sont corrects.
            </p>
          ) : null}
        </div>
        <div className="text-xs text-slate-500">
          {isNer ? `À vous : ${ownedCount} · Chargés : ${items.length}` : `Chargés : ${items.length}`}
        </div>
      </div>

      {error && (
        <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-3">
          <input
            className="w-64 rounded border border-slate-200 px-3 py-2 text-sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Rechercher par référence, GTIN, identifiant de variante…"
          />
          {isNer ? (
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={mineOnly}
                onChange={(event) => setMineOnly(event.target.checked)}
              />
              Mes produits seulement
            </label>
          ) : null}
          <select
            className="rounded border border-slate-200 px-2 py-2 text-xs text-slate-600"
            value={limit}
            onChange={(event) => setLimit(Number(event.target.value))}
          >
            <option value={100}>100 lignes</option>
            <option value={200}>200 lignes</option>
            <option value={400}>400 lignes</option>
          </select>
          <button
            className="rounded-full bg-slate-900 px-4 py-2 text-xs font-semibold text-white"
            onClick={applySearch}
            disabled={loading}
          >
            {loading ? "Chargement…" : "Rechercher"}
          </button>
        </div>
      </div>

      <div className="overflow-auto rounded-2xl border border-slate-200 bg-white">
        <table className="min-w-full text-xs">
          <thead className="bg-slate-50">
            <tr>
              <th className="px-2 py-2 text-left">Identifiant</th>
              <th className="px-2 py-2 text-left">Partenaire</th>
              <th className="px-2 py-2 text-left">Produit</th>
              <th className="px-2 py-2 text-left">Référence</th>
              <th className="px-2 py-2 text-left">GTIN</th>
              <th className="px-2 py-2 text-left">Pointure</th>
              <th className="px-2 py-2 text-right" title="Votre prix ; en dessous : le prix le plus bas ailleurs pour le même GTIN">
                Prix
              </th>
              <th className="px-2 py-2 text-right">Stock</th>
              <th className="px-2 py-2 text-left">Canaux</th>
              <th className="px-2 py-2 text-left">Mis à jour</th>
              <th className="px-2 py-2 text-left">Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr key={row.supplierVariantId} className="border-t">
                <td className="px-2 py-2 font-mono">{row.supplierVariantId}</td>
                <td className="px-2 py-2 text-slate-700">
                  {row.partnerDisplayName ?? row.partnerKeyResolved ?? row.providerKey ?? "—"}
                </td>
                <td className="px-2 py-2 min-w-[10rem] max-w-[18rem]">
                  <span className="line-clamp-2" title={row.displayProductName ?? row.supplierProductName ?? ""}>
                    {row.displayProductName ?? row.supplierProductName ?? "—"}
                  </span>
                </td>
                <td className="px-2 py-2">{row.supplierSku ?? "—"}</td>
                <td className="px-2 py-2 font-mono">{row.gtin ?? "—"}</td>
                <td className="px-2 py-2">{row.sizeRaw ?? "—"}</td>
                <td className="px-2 py-2 text-right align-top">
                  <div className="inline-flex flex-col items-end">
                    {row.owned ? (
                      <input
                        className="w-20 rounded border border-slate-200 px-1 py-0.5 text-right"
                        value={editPrice[row.supplierVariantId] ?? normalizeNumber(row.price ?? "")}
                        onChange={(event) =>
                          setEditPrice((prev) => ({
                            ...prev,
                            [row.supplierVariantId]: event.target.value,
                          }))
                        }
                      />
                    ) : (
                      <span className="text-slate-500">{row.price ?? "-"}</span>
                    )}
                    <PriceReferenceHint
                      row={row}
                      priceFieldValue={editPrice[row.supplierVariantId] ?? normalizeNumber(row.price ?? "")}
                    />
                  </div>
                </td>
                <td className="px-2 py-2 text-right">
                  {row.owned ? (
                    <input
                      className="w-16 rounded border border-slate-200 px-1 py-0.5 text-right"
                      value={editStock[row.supplierVariantId] ?? normalizeNumber(row.stock ?? 0)}
                      onChange={(event) =>
                        setEditStock((prev) => ({
                          ...prev,
                          [row.supplierVariantId]: event.target.value,
                        }))
                      }
                    />
                  ) : (
                    <span className="text-slate-400">—</span>
                  )}
                </td>
                <td className="px-2 py-2 min-w-[18rem]">
                  <div className="flex flex-wrap gap-1">
                    {/* DB: product exists in catalog (trivially true here) */}
                    <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] text-emerald-700" title="Le produit existe dans notre base">
                      DB:OK
                    </span>
                    {/* Shopify live state */}
                    <ChannelBadge label="SHP" state={row.channelStates?.shopify ?? null} />
                    {/* Galaxus preflight + live state */}
                    <PreflightBadge
                      label="GLX"
                      result={row.owned ? preflightGalaxus(row) : null}
                      liveState={row.channelStates?.galaxus ?? null}
                    />
                    {/* Decathlon preflight + live state */}
                    <PreflightBadge
                      label="DCT"
                      result={row.owned ? preflightDecathlon(row) : null}
                      liveState={row.channelStates?.decathlon ?? null}
                    />
                  </div>
                </td>
                <td className="px-2 py-2">{row.updatedAt ? new Date(row.updatedAt).toLocaleString("fr-CH") : "-"}</td>
                <td className="px-2 py-2">
                  {row.owned ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="rounded-full border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-800"
                        onClick={() => setDetailVariantId(row.supplierVariantId)}
                      >
                        Fiche produit
                      </button>
                      <button
                        className="rounded-full bg-[#55b3f3] px-3 py-1 text-xs font-semibold text-slate-950 disabled:opacity-50"
                        onClick={() => saveInline(row)}
                        disabled={busyId === row.supplierVariantId}
                      >
                        {busyId === row.supplierVariantId ? "Enregistrement…" : "Enregistrer"}
                      </button>
                      <button
                        className="rounded-full border border-red-200 px-3 py-1 text-xs text-red-600"
                        onClick={() => deleteRow(row)}
                        disabled={busyId === row.supplierVariantId}
                      >
                        Retirer
                      </button>
                    </div>
                  ) : (
                    <span className="text-slate-400">Lecture seule</span>
                  )}
                </td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr>
                <td className="px-2 py-4 text-center text-slate-500" colSpan={11}>
                  Aucun produit trouvé.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {nextOffset !== null && (
        <button
          className="rounded-full border border-slate-200 px-4 py-2 text-xs text-slate-600"
          onClick={() => loadItems(nextOffset, "append")}
          disabled={loading}
        >
          Charger la suite
        </button>
      )}

      <PartnerProductDataModal
        open={detailVariantId != null}
        supplierVariantId={detailVariantId}
        isNer={isNer}
        onClose={() => setDetailVariantId(null)}
        onSaved={() => void loadItems(offset, "replace")}
      />
    </div>
  );
}
