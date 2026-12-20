"use client";

import { useState } from "react";
import { api, money, type Candidate, type Suggestion, type Watch } from "./types";

const CONDITIONS = [
  { code: "NEW_TAGS", label: "Neuf avec étiquette" },
  { code: "NEW", label: "Neuf sans étiquette" },
  { code: "VERY_GOOD", label: "Très bon état" },
  { code: "GOOD", label: "Bon état" },
  { code: "FAIR", label: "Satisfaisant" },
];

type Form = {
  name: string;
  category: string;
  query: string;
  region: string;
  strictWords: boolean;
  excludeWords: string;
  sizes: string;
  conditions: string[];
  maxPrice: string;
  resaleMode: "NONE" | "VINTED" | "MANUAL" | "STOCKX";
  resalePrice: string;
  resalePercent: string;
  minProfit: string;
  stockx: Candidate | null;
  sourceUrl: string | null;
};

function formOf(w: Watch | null): Form {
  return {
    name: w?.name ?? "",
    category: w?.category ?? "",
    query: w?.query ?? "",
    region: w?.region ?? "FR",
    strictWords: w?.strictWords ?? true,
    excludeWords: (w?.excludeWords ?? []).join(", "),
    sizes: (w?.sizes ?? []).join(", "),
    conditions: w?.conditions ?? [],
    maxPrice: w?.maxPrice != null ? String(w.maxPrice) : "",
    resaleMode: w?.resaleMode ?? "VINTED",
    resalePrice: w?.resalePrice != null ? String(w.resalePrice) : "",
    resalePercent: String(w?.resalePercent ?? 100),
    minProfit: w?.minProfit != null ? String(w.minProfit) : "10",
    stockx: w?.stockxId ? { id: w.stockxId, slug: w.stockxSlug ?? "", title: w.stockxTitle ?? "", sku: w.stockxSku, image: w.stockxImage, lowestAsk: w.refPrices?.fallback ?? null } : null,
    sourceUrl: w?.sourceUrl ?? null,
  };
}

const field = "w-full rounded-2xl border border-[#f0dfd3] bg-white px-4 py-3 text-[15px] text-[#3b2f2a] outline-none placeholder:text-[#c4b2a6] focus:border-[#0a8f8f] focus:ring-2 focus:ring-[#0a8f8f]/20";
const label = "mb-1.5 block text-[13px] font-semibold text-[#7a6557]";

export default function WatchEditor({
  watch,
  categories,
  currency,
  onClose,
  onSaved,
}: {
  watch: Watch | null;
  categories: string[];
  currency: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [step, setStep] = useState<"paste" | "form">(watch ? "form" : "paste");
  const [pasted, setPasted] = useState("");
  const [form, setForm] = useState<Form>(() => formOf(watch));
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refQuery, setRefQuery] = useState("");
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const resolve = async () => {
    if (pasted.trim().length < 2) return;
    setBusy(true);
    setError(null);
    const r = await api<{ suggestion: Suggestion }>("/api/vinted/resolve", { method: "POST", body: { input: pasted } });
    setBusy(false);
    if (!r.ok) return setError(r.error ?? "Ça n'a pas marché.");
    const s = r.suggestion;
    setForm((f) => ({
      ...f,
      name: s.name,
      query: s.query,
      maxPrice: s.maxPrice != null ? String(s.maxPrice) : "",
      sourceUrl: s.sourceUrl,
      stockx: s.stockx,
      resaleMode: s.stockx ? "STOCKX" : "VINTED",
      resalePercent: s.stockx ? "85" : "100",
      // StockX prices are for new items: start with the conditions that compare.
      conditions: s.stockx ? ["NEW_TAGS", "NEW"] : [],
    }));
    setCandidates(s.candidates);
    setNote(s.note);
    setStep("form");
  };

  const searchRef = async () => {
    const q = (refQuery || form.query).trim();
    if (q.length < 3) return;
    setBusy(true);
    const r = await api<{ suggestion: Suggestion }>("/api/vinted/resolve", { method: "POST", body: { input: q, stockx: true } });
    setBusy(false);
    if (!r.ok) return setError(r.error ?? "Ça n'a pas marché.");
    const s = r.suggestion;
    if (s.stockx) {
      set("stockx", s.stockx);
      setCandidates([]);
    } else {
      setCandidates(s.candidates);
      if (s.candidates.length === 0) setError("Aucun produit StockX trouvé avec ces mots.");
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const body = {
      name: form.name || form.query,
      category: form.category,
      query: form.query,
      strictWords: form.strictWords,
      excludeWords: form.excludeWords,
      sizes: form.sizes,
      conditions: form.conditions,
      maxPrice: form.maxPrice,
      resaleMode: form.resaleMode,
      resalePrice: form.resaleMode === "MANUAL" ? form.resalePrice : null,
      resalePercent: form.resaleMode === "STOCKX" ? form.resalePercent : 100,
      minProfit: form.resaleMode === "NONE" ? null : form.minProfit,
      stockxId: form.resaleMode === "STOCKX" ? form.stockx?.id ?? null : null,
      stockxSlug: form.resaleMode === "STOCKX" ? form.stockx?.slug ?? null : null,
      sourceUrl: form.sourceUrl,
    };
    const r = watch
      ? await api<{ reset?: boolean }>(`/api/vinted/watches/${watch.id}`, { method: "PATCH", body })
      : await api<{ first?: { kept: number; ok: boolean } }>("/api/vinted/watches", { method: "POST", body });
    setBusy(false);
    if (!r.ok) return setError(r.error ?? "Ça n'a pas marché.");
    const first = (r as { first?: { kept: number; ok: boolean } }).first;
    onSaved(watch ? "Recherche mise à jour ✨" : first?.ok ? `C'est parti ! ${first.kept} annonce${first.kept > 1 ? "s" : ""} déjà trouvée${first.kept > 1 ? "s" : ""} 🎉` : "Recherche créée ✨");
  };

  const toggleCondition = (code: string) => set("conditions", form.conditions.includes(code) ? form.conditions.filter((c) => c !== code) : [...form.conditions, code]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-[#3b2f2a]/40 backdrop-blur-sm sm:items-center" onClick={onClose}>
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-[28px] bg-[#fffaf6] p-5 pb-8 shadow-2xl sm:rounded-[28px]" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-xl font-bold text-[#3b2f2a]">{watch ? "Modifier la recherche" : "Nouvelle recherche"}</h2>
          <button onClick={onClose} className="h-9 w-9 rounded-full bg-[#f6e9df] text-lg text-[#7a6557]" aria-label="Fermer">
            ×
          </button>
        </div>

        {step === "paste" ? (
          <div>
            <p className="mb-3 text-[15px] text-[#7a6557]">Colle un lien <b>Vinted</b> (une annonce ou une recherche), ou écris simplement ce que tu cherches.</p>
            <textarea
              autoFocus
              rows={3}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder="https://www.vinted.fr/items/…  ou  sac longchamp pliage"
              className={field}
            />
            {error && <p className="mt-2 text-sm text-[#d6455d]">{error}</p>}
            <button onClick={resolve} disabled={busy || pasted.trim().length < 2} className="mt-4 w-full rounded-2xl bg-[#0a8f8f] py-3.5 text-[16px] font-bold text-white shadow-md shadow-[#0a8f8f]/25 disabled:opacity-50">
              {busy ? "Je regarde…" : "Continuer"}
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {note && <p className="rounded-2xl bg-[#fff1c9] px-4 py-3 text-sm text-[#7a5b00]">{note}</p>}

            <div>
              <label className={label}>Mots recherchés sur Vinted</label>
              <input value={form.query} onChange={(e) => set("query", e.target.value)} className={field} placeholder="sac longchamp pliage" />
              <label className="mt-2 flex items-center gap-2 text-[13px] text-[#7a6557]">
                <input type="checkbox" checked={form.strictWords} onChange={(e) => set("strictWords", e.target.checked)} className="h-4 w-4 accent-[#0a8f8f]" />
                Tous ces mots doivent être dans le titre de l'annonce
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={label}>Nom</label>
                <input value={form.name} onChange={(e) => set("name", e.target.value)} className={field} placeholder="Longchamp" />
              </div>
              <div>
                <label className={label}>Catégorie</label>
                <input value={form.category} onChange={(e) => set("category", e.target.value)} className={field} placeholder="Sacs" list="vinted-categories" />
                <datalist id="vinted-categories">
                  {categories.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={label}>Prix max (€)</label>
                <input inputMode="decimal" value={form.maxPrice} onChange={(e) => set("maxPrice", e.target.value)} className={field} placeholder="40" />
              </div>
              <div>
                <label className={label}>Tailles (vide = toutes)</label>
                <input value={form.sizes} onChange={(e) => set("sizes", e.target.value)} className={field} placeholder="S, M  ou  38, 39" />
              </div>
            </div>

            <div>
              <label className={label}>État (rien de coché = tous)</label>
              <div className="flex flex-wrap gap-2">
                {CONDITIONS.map((c) => {
                  const on = form.conditions.includes(c.code);
                  return (
                    <button key={c.code} type="button" onClick={() => toggleCondition(c.code)} className={`rounded-full px-3.5 py-2 text-[13px] font-semibold ${on ? "bg-[#0a8f8f] text-white" : "bg-white text-[#7a6557] ring-1 ring-[#f0dfd3]"}`}>
                      {c.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className={label}>Mots à éviter</label>
              <input value={form.excludeWords} onChange={(e) => set("excludeWords", e.target.value)} className={field} placeholder="abîmé, tache, copie" />
            </div>

            <div className="rounded-3xl bg-[#fdeee4] p-4">
              <p className="mb-3 text-[15px] font-bold text-[#3b2f2a]">Comment je sais si c'est rentable ? 💸</p>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ["VINTED", "Prix habituel Vinted"],
                    ["MANUAL", "Mon prix de revente"],
                    ["NONE", "Tout montrer"],
                    ["STOCKX", "Prix StockX (neuf)"],
                  ] as const
                ).map(([mode, text]) => (
                  <button key={mode} type="button" onClick={() => set("resaleMode", mode)} className={`rounded-2xl px-2 py-2.5 text-[13px] font-bold ${form.resaleMode === mode ? "bg-[#ff7a90] text-white shadow" : "bg-white text-[#7a6557]"}`}>
                    {text}
                  </button>
                ))}
              </div>

              {form.resaleMode === "VINTED" && (
                <p className="mt-3 text-[13px] text-[#7a6557]">Je calcule le prix habituel des annonces pareilles sur Vinted, et je te montre celles qui sont nettement en dessous.</p>
              )}

              {form.resaleMode === "STOCKX" && (
                <div className="mt-3 space-y-2">
                  {form.stockx ? (
                    <div className="flex items-center gap-3 rounded-2xl bg-white p-3">
                      {form.stockx.image && <img src={form.stockx.image} alt="" className="h-12 w-16 rounded-lg object-contain" />}
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-semibold text-[#3b2f2a]">{form.stockx.title}</p>
                        <p className="text-[12px] text-[#7a6557]">
                          {form.stockx.sku ?? ""} {form.stockx.lowestAsk ? `· autour de ${money(form.stockx.lowestAsk, currency)}` : ""}
                        </p>
                      </div>
                      <button type="button" onClick={() => set("stockx", null)} className="text-[13px] font-semibold text-[#0a8f8f]">
                        Changer
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="flex gap-2">
                        <input value={refQuery} onChange={(e) => setRefQuery(e.target.value)} className={field} placeholder="Nom, référence ou lien StockX" />
                        <button type="button" onClick={searchRef} disabled={busy} className="shrink-0 rounded-2xl bg-[#3b2f2a] px-4 text-[14px] font-bold text-white disabled:opacity-50">
                          Chercher
                        </button>
                      </div>
                      {candidates.length > 0 && <p className="text-[13px] text-[#7a6557]">C'est lequel ?</p>}
                      {candidates.map((c) => (
                        <button key={c.id} type="button" onClick={() => set("stockx", c)} className="flex w-full items-center gap-3 rounded-2xl bg-white p-2.5 text-left">
                          {c.image && <img src={c.image} alt="" className="h-11 w-14 rounded-lg object-contain" />}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[14px] font-semibold text-[#3b2f2a]">{c.title}</span>
                            <span className="text-[12px] text-[#7a6557]">
                              {c.sku ?? ""} {c.lowestAsk ? `· dès ${money(c.lowestAsk, currency)}` : ""}
                            </span>
                          </span>
                        </button>
                      ))}
                    </>
                  )}
                  <p className="text-[12px] text-[#9b8778]">Pour les articles neufs que StockX vend (sneakers, streetwear, sacs de marque). Prix du neuf, à la taille de l'annonce quand elle est connue.</p>
                </div>
              )}

              {form.resaleMode === "MANUAL" && (
                <div className="mt-3">
                  <label className={label}>Je le revends combien ({currency === "EUR" ? "€" : currency})</label>
                  <input inputMode="decimal" value={form.resalePrice} onChange={(e) => set("resalePrice", e.target.value)} className={field} placeholder="45" />
                </div>
              )}

              {form.resaleMode !== "NONE" && (
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <div>
                    <label className={label}>Gain minimum ({currency === "EUR" ? "€" : currency})</label>
                    <input inputMode="decimal" value={form.minProfit} onChange={(e) => set("minProfit", e.target.value)} className={field} placeholder="10" />
                  </div>
                  {form.resaleMode === "STOCKX" && (
                    <div>
                      <label className={label}>Je garde après frais (%)</label>
                      <input inputMode="numeric" value={form.resalePercent} onChange={(e) => set("resalePercent", e.target.value)} className={field} placeholder="85" />
                    </div>
                  )}
                </div>
              )}
              {form.resaleMode === "NONE" && <p className="mt-3 text-[13px] text-[#7a6557]">Toutes les annonces qui passent tes filtres s'affichent, sans calcul de gain.</p>}
            </div>

            {error && <p className="text-sm text-[#d6455d]">{error}</p>}
            <button onClick={save} disabled={busy || form.query.trim().length < 2} className="w-full rounded-2xl bg-[#0a8f8f] py-3.5 text-[16px] font-bold text-white shadow-md shadow-[#0a8f8f]/25 disabled:opacity-50">
              {busy ? "Un instant…" : watch ? "Enregistrer" : "Lancer la recherche"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
