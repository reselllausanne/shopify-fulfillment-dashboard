"use client";

import { useEffect, useState } from "react";
import {
  mergeMoqIntoManualNote,
  parseMoqFromManualNote,
} from "@/galaxus/exports/stockMoq";

export type PartnerProductDataModalProps = {
  open: boolean;
  supplierVariantId: string | null;
  isNer?: boolean;
  onClose: () => void;
  onSaved: () => void;
};

type VariantJson = Record<string, unknown>;

function field(v: VariantJson | null, key: string): string {
  if (!v) return "";
  const x = v[key];
  if (x === null || x === undefined) return "";
  if (typeof x === "boolean") return x ? "1" : "";
  return String(x);
}

/** Strip moq/oqs tokens so the note field stays human-editable. */
function noteWithoutMoq(manualNote: unknown): string {
  return mergeMoqIntoManualNote(String(manualNote ?? ""), null) ?? "";
}

export function PartnerProductDataModal({ open, supplierVariantId, isNer = false, onClose, onSaved }: PartnerProductDataModalProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [listingBusy, setListingBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [v, setV] = useState<VariantJson | null>(null);
  const [mapping, setMapping] = useState<{ status?: string; kickdbVariantId?: string | null } | null>(null);
  const [imageUrl1, setImageUrl1] = useState("");
  const [imageUrl2, setImageUrl2] = useState("");
  const [imageUrl3, setImageUrl3] = useState("");
  const [moq, setMoq] = useState("");

  useEffect(() => {
    if (!open || !supplierVariantId) {
      setV(null);
      setMapping(null);
      setImageUrl1("");
      setImageUrl2("");
      setImageUrl3("");
      setMoq("");
      return;
    }
    setErr(null);
    setMsg(null);
    setLoading(true);
    void (async () => {
      try {
        const res = await fetch(`/api/partners/variants/${encodeURIComponent(supplierVariantId)}`, {
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error ?? "Chargement impossible");
        const variant = data.variant as VariantJson;
        const parsedMoq = parseMoqFromManualNote(
          variant.manualNote != null ? String(variant.manualNote) : null
        );
        setMoq(parsedMoq ? String(parsedMoq.minimumOrderQuantity) : "");
        setV({
          ...variant,
          manualNote: noteWithoutMoq(variant.manualNote),
        });
        setMapping(data.mapping ?? null);
        // Populate image URL fields from images array, then fallback to hosted/source
        const rawImages = variant.images;
        const arr: string[] = Array.isArray(rawImages)
          ? rawImages.map((x: unknown) => (typeof x === "string" ? x : "")).filter(Boolean)
          : [];
        setImageUrl1(arr[0] ?? String(variant.hostedImageUrl ?? variant.sourceImageUrl ?? ""));
        setImageUrl2(arr[1] ?? "");
        setImageUrl3(arr[2] ?? "");
      } catch (e: unknown) {
        setErr(e instanceof Error ? e.message : "Chargement impossible");
        setV(null);
        setMoq("");
      } finally {
        setLoading(false);
      }
    })();
  }, [open, supplierVariantId]);

  const setScalar = (key: string, value: string) => {
    setV((prev) => (prev ? { ...prev, [key]: value } : prev));
  };
  /** A manual price or stock is only read on a locked row: typing one locks it. */
  const setManual = (key: "manualPrice" | "manualStock", value: string) => {
    setV((prev) => (prev ? { ...prev, [key]: value, ...(value.trim() ? { manualLock: true } : {}) } : prev));
  };

  const save = async () => {
    if (!v?.supplierVariantId) return;
    setSaving(true);
    setErr(null);
    setMsg(null);
    try {
      const images: string[] = [imageUrl1.trim(), imageUrl2.trim(), imageUrl3.trim()].filter(Boolean);

      const price = Number.parseFloat(String(v.price ?? "").replace(",", "."));
      const stock = Number.parseInt(String(v.stock ?? ""), 10);
      if (!Number.isFinite(price) || price < 0) throw new Error("Prix invalide");
      if (!Number.isFinite(stock) || stock < 0) throw new Error("Stock invalide");

      const wg = String(v.weightGrams ?? "").trim();
      const weightGrams = wg === "" ? null : Number.parseInt(wg, 10);
      if (wg !== "" && !Number.isFinite(weightGrams)) throw new Error("Poids (grammes) invalide");

      const lead = String(v.leadTimeDays ?? "").trim();
      const leadTimeDays = lead === "" ? null : Number.parseInt(lead, 10);
      if (lead !== "" && !Number.isFinite(leadTimeDays)) throw new Error("Délai de livraison (jours) invalide");

      const moqTrim = moq.trim();
      const moqValue = moqTrim === "" ? null : Number.parseInt(moqTrim, 10);
      if (moqTrim !== "" && (!Number.isFinite(moqValue) || (moqValue ?? 0) < 1)) {
        throw new Error("La quantité minimale doit être un nombre entier positif");
      }

      const iv = String(v.imageVersion ?? "").trim();
      const imageVersion = iv === "" ? null : Number.parseInt(iv, 10);
      if (iv !== "" && !Number.isFinite(imageVersion)) throw new Error("Version d'image invalide");

      const payload: Record<string, unknown> = {
        supplierVariantId: String(v.supplierVariantId),
        supplierSku: String(v.supplierSku ?? "").trim() || undefined,
        providerKey: String(v.providerKey ?? "").trim() || null,
        gtin: String(v.gtin ?? "").trim() || null,
        supplierBrand: String(v.supplierBrand ?? "").trim() || null,
        supplierProductName: String(v.supplierProductName ?? "").trim() || null,
        supplierGender: String(v.supplierGender ?? "").trim() || null,
        supplierColorway: String(v.supplierColorway ?? "").trim() || null,
        sizeRaw: String(v.sizeRaw ?? "").trim() || null,
        sizeNormalized: String(v.sizeNormalized ?? "").trim() || null,
        price,
        stock,
        weightGrams,
        images,
        sourceImageUrl: images[0] ?? null,
        hostedImageUrl: null,
        leadTimeDays,
        manualNote: String(v.manualNote ?? "").trim() || null,
        moq: moqValue,
      };

      // NER-only / internal fields — non-NER partners cannot edit these via the catalog API.
      if (isNer) {
        payload.imageSyncStatus = String(v.imageSyncStatus ?? "").trim() || null;
        payload.imageVersion = imageVersion;
        payload.imageSyncError = String(v.imageSyncError ?? "").trim() || null;
        payload.deliveryType = String(v.deliveryType ?? "").trim() || null;

        const mp = String(v.manualPrice ?? "").trim();
        if (mp !== "") {
          const m = Number.parseFloat(mp.replace(",", "."));
          if (!Number.isFinite(m)) throw new Error("Prix manuel invalide");
          payload.manualPrice = m;
        } else {
          payload.manualPrice = null;
        }

        const ms = String(v.manualStock ?? "").trim();
        if (ms !== "") {
          const m = Number.parseInt(ms, 10);
          if (!Number.isFinite(m)) throw new Error("Stock manuel invalide");
          payload.manualStock = m;
        } else {
          payload.manualStock = null;
        }

        payload.manualLock = Boolean(v.manualLock);
      }

      const res = await fetch("/api/partners/catalog/variants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updates: [payload] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error ?? "Enregistrement impossible");
      setMsg("Enregistré.");
      onSaved();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  };

  const listingReady = async () => {
    if (!supplierVariantId) return;
    setListingBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch(
        `/api/partners/variants/${encodeURIComponent(supplierVariantId)}/listing-ready`,
        { method: "POST" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error ?? "Impossible de marquer le produit comme prêt");
      setMsg(data.message ?? "Marqué comme prêt pour la publication (sans fiche KickDB).");
      onSaved();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : "Marquage impossible");
    } finally {
      setListingBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl">
        <div className="sticky top-0 flex items-center justify-between border-b border-slate-100 bg-white px-4 py-3">
          <div>
            <div className="text-sm font-semibold text-slate-900">Fiche produit</div>
            <div className="text-xs text-slate-500 font-mono">{supplierVariantId ?? ""}</div>
            {mapping ? (
              <div className="text-[11px] text-slate-500 mt-0.5">
                Correspondance : {mapping.status ?? "—"}
                {mapping.kickdbVariantId ? " · liée à une fiche KickDB" : " · sans fiche KickDB"}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="rounded-full border border-slate-200 px-3 py-1 text-xs text-slate-600 hover:bg-slate-50"
            onClick={onClose}
          >
            Fermer
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          {err ? (
            <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-red-700">{err}</div>
          ) : null}
          {msg ? (
            <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800">{msg}</div>
          ) : null}

          {loading ? (
            <div className="text-slate-500 py-8 text-center">Chargement…</div>
          ) : v ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] font-medium text-slate-600">Votre référence</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 font-mono"
                  value={field(v, "supplierSku")}
                  onChange={(e) => setScalar("supplierSku", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">GTIN</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 font-mono"
                  value={field(v, "gtin")}
                  onChange={(e) => setScalar("gtin", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Clé fournisseur</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 font-mono text-[11px]"
                  value={field(v, "providerKey")}
                  onChange={(e) => setScalar("providerKey", e.target.value)}
                />
                <span className="block text-[10px] text-slate-400">
                  Doit suivre la règle Galaxus : construite à partir du GTIN et de l'identifiant de variante.
                </span>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Prix (CHF)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                  value={field(v, "price")}
                  onChange={(e) => setScalar("price", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Stock</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                  value={field(v, "stock")}
                  onChange={(e) => setScalar("stock", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Marque</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5"
                  value={field(v, "supplierBrand")}
                  onChange={(e) => setScalar("supplierBrand", e.target.value)}
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] font-medium text-slate-600">Nom du produit</span>
                <textarea
                  className="w-full min-h-[3rem] rounded border border-slate-200 px-2 py-1.5"
                  rows={2}
                  value={field(v, "supplierProductName")}
                  onChange={(e) => setScalar("supplierProductName", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Genre (Decathlon / caractéristiques)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5"
                  placeholder="ex. homme, femme, unisexe"
                  value={field(v, "supplierGender")}
                  onChange={(e) => setScalar("supplierGender", e.target.value)}
                />
                <span className="block text-[10px] text-slate-400">
                  Utilisé quand il n'y a pas de fiche KickDB (remplace le genre de la fiche).
                </span>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Coloris (Decathlon / caractéristiques)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5"
                  placeholder="ex. Cement / Douglas Fir"
                  value={field(v, "supplierColorway")}
                  onChange={(e) => setScalar("supplierColorway", e.target.value)}
                />
                <span className="block text-[10px] text-slate-400">
                  Utilisé quand il n'y a pas de fiche KickDB (remplace le coloris de la fiche).
                </span>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Pointure (telle que saisie)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5"
                  value={field(v, "sizeRaw")}
                  onChange={(e) => setScalar("sizeRaw", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Pointure (normalisée)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5"
                  value={field(v, "sizeNormalized")}
                  onChange={(e) => setScalar("sizeNormalized", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Poids (g)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                  value={field(v, "weightGrams")}
                  onChange={(e) => setScalar("weightGrams", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Délai de livraison (jours)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                  value={field(v, "leadTimeDays")}
                  onChange={(e) => setScalar("leadTimeDays", e.target.value)}
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Quantité minimale de commande (Galaxus)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                  value={moq}
                  onChange={(e) => setMoq(e.target.value)}
                  placeholder="1"
                />
                <span className="block text-[10px] text-slate-400">
                  Vide = 1 par défaut. Remplace la valeur « moq= » de la note à l'enregistrement.
                </span>
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] font-medium text-slate-600">Adresse de l'image 1 (principale)</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 font-mono text-[11px]"
                  value={imageUrl1}
                  onChange={(e) => setImageUrl1(e.target.value)}
                  placeholder="https://..."
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] font-medium text-slate-600">Adresse de l'image 2</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 font-mono text-[11px]"
                  value={imageUrl2}
                  onChange={(e) => setImageUrl2(e.target.value)}
                  placeholder="https://..."
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] font-medium text-slate-600">Adresse de l'image 3</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5 font-mono text-[11px]"
                  value={imageUrl3}
                  onChange={(e) => setImageUrl3(e.target.value)}
                  placeholder="https://..."
                />
              </label>
              {isNer ? (
                <>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-slate-600">État de synchronisation des images</span>
                    <input
                      className="w-full rounded border border-slate-200 px-2 py-1.5"
                      value={field(v, "imageSyncStatus")}
                      onChange={(e) => setScalar("imageSyncStatus", e.target.value)}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-slate-600">Version des images</span>
                    <input
                      className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                      value={field(v, "imageVersion")}
                      onChange={(e) => setScalar("imageVersion", e.target.value)}
                    />
                  </label>
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-[11px] font-medium text-slate-600">Erreur de synchronisation des images</span>
                    <input
                      className="w-full rounded border border-slate-200 px-2 py-1.5 text-[11px]"
                      value={field(v, "imageSyncError")}
                      onChange={(e) => setScalar("imageSyncError", e.target.value)}
                    />
                  </label>
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-[11px] font-medium text-slate-600">Type de livraison</span>
                    <input
                      className="w-full rounded border border-slate-200 px-2 py-1.5"
                      value={field(v, "deliveryType")}
                      onChange={(e) => setScalar("deliveryType", e.target.value)}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-slate-600">Prix manuel</span>
                    <input
                      className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                      value={field(v, "manualPrice")}
                      onChange={(e) => setManual("manualPrice", e.target.value)}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-slate-600">Stock manuel</span>
                    <input
                      className="w-full rounded border border-slate-200 px-2 py-1.5 text-right"
                      value={field(v, "manualStock")}
                      onChange={(e) => setManual("manualStock", e.target.value)}
                    />
                  </label>
                  <label className="flex items-center gap-2 sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={Boolean(v.manualLock)}
                      onChange={(e) => setV((prev) => (prev ? { ...prev, manualLock: e.target.checked } : prev))}
                    />
                    <span className="text-[11px] font-medium text-slate-600">Verrou manuel (sans lui, le prix et le stock manuels ne sont pas utilisés)</span>
                  </label>
                </>
              ) : null}
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] font-medium text-slate-600">Note</span>
                <input
                  className="w-full rounded border border-slate-200 px-2 py-1.5"
                  value={field(v, "manualNote")}
                  onChange={(e) => setScalar("manualNote", e.target.value)}
                />
              </label>
              <div className="sm:col-span-2 rounded border border-slate-100 bg-slate-50 px-2 py-2 text-[10px] text-slate-500 space-y-0.5">
                <div>Dernière synchronisation : {field(v, "lastSyncAt") || "—"}</div>
                <div>Dernière modification : {field(v, "updatedAt") || "—"}</div>
              </div>
            </div>
          ) : (
            <div className="text-slate-500 py-6 text-center">Aucune donnée</div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <button
              type="button"
              className="rounded-full border border-slate-200 px-3 py-1.5 text-xs text-slate-700"
              onClick={onClose}
            >
              Annuler
            </button>
            <button
              type="button"
              className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900 disabled:opacity-50"
              disabled={!v || listingBusy || saving}
              onClick={() => void listingReady()}
            >
              {listingBusy ? "…" : "Sans fiche KickDB : prêt à publier"}
            </button>
            <button
              type="button"
              className="rounded-full bg-[#55b3f3] px-4 py-1.5 text-xs font-semibold text-slate-950 disabled:opacity-50"
              disabled={!v || saving || listingBusy}
              onClick={() => void save()}
            >
              {saving ? "Enregistrement…" : "Enregistrer"}
            </button>
          </div>
          <p className="text-[10px] text-slate-500 leading-snug">
            <strong>Enregistrer</strong> sauvegarde la fiche (GTIN, images, noms, etc.). Quand aucune fiche KickDB
            n'existe pour cette référence, utilisez <strong>Sans fiche KickDB : prêt à publier</strong> une fois le GTIN,
            la clé fournisseur et l'image corrects : le produit est alors publié sur Galaxus et Decathlon à partir de vos
            propres données. Pour Decathlon sans fiche KickDB, renseignez aussi le <strong>Genre</strong> et le{" "}
            <strong>Coloris</strong> ci-dessus.
          </p>
        </div>
      </div>
    </div>
  );
}
