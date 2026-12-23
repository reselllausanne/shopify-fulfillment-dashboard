"use client";

import { useState } from "react";
import { api, type Watch } from "./types";

const CONDITIONS = [
  { code: "NEW_TAGS", label: "Neuf avec étiquette" },
  { code: "NEW", label: "Neuf sans étiquette" },
  { code: "VERY_GOOD", label: "Très bon état" },
  { code: "GOOD", label: "Bon état" },
  { code: "FAIR", label: "Satisfaisant" },
];

const MATCH = [
  { mode: "ANY", label: "Très large", hint: "Tout ce que Vinted propose pour ces mots." },
  { mode: "SOME", label: "Large", hint: "Ton mot principal (le premier, ex. « botte ») est dans le titre de l'annonce." },
  { mode: "ALL", label: "Précis", hint: "Tous tes mots sont dans le titre de l'annonce." },
] as const;

/** Her budget (Théo, 12-23): 1 to 25 €, buyer protection included. */
const DEFAULT_MIN_PRICE = "1";
const DEFAULT_MAX_PRICE = "25";

const BASE_CATEGORIES = ["Chaussures", "Vêtements", "Sacs"];

const field = "w-full rounded-2xl border border-[#f0dfd3] bg-white px-4 py-3 text-[16px] text-[#3b2f2a] outline-none placeholder:text-[#c4b2a6] focus:border-[#0a8f8f] focus:ring-2 focus:ring-[#0a8f8f]/20";
const label = "mb-1.5 block text-[13px] font-semibold text-[#7a6557]";

/**
 * New search: one box. One line = one search; a pasted list makes them all at once. Everything else is optional
 * and folded away. Editing a search shows the same fields for that one search.
 */
export default function WatchEditor({
  watch,
  categories,
  onClose,
  onSaved,
}: {
  watch: Watch | null;
  categories: string[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [text, setText] = useState(watch?.query ?? "");
  const [category, setCategory] = useState(watch?.category ?? "");
  const [maxPrice, setMaxPrice] = useState(watch ? (watch.maxPrice != null ? String(watch.maxPrice) : "") : DEFAULT_MAX_PRICE);
  const [minPrice, setMinPrice] = useState(watch ? (watch.minPrice != null ? String(watch.minPrice) : "") : DEFAULT_MIN_PRICE);
  const [sizes, setSizes] = useState((watch?.sizes ?? []).join(", "));
  const [conditions, setConditions] = useState<string[]>(watch?.conditions ?? []);
  const [excludeWords, setExcludeWords] = useState((watch?.excludeWords ?? []).join(", "));
  const [matchMode, setMatchMode] = useState<string>(watch?.matchMode ?? "SOME");
  const [more, setMore] = useState(Boolean(watch));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length >= 2);
  const allCategories = Array.from(new Set([...BASE_CATEGORIES, ...categories]));

  const save = async () => {
    setBusy(true);
    setError(null);
    const common = { minPrice, maxPrice, sizes, conditions, excludeWords, matchMode };
    if (watch) {
      const query = lines.join(" ");
      const r = await api(`/api/vinted/watches/${watch.id}`, { method: "PATCH", body: { ...common, query, name: query, category } });
      setBusy(false);
      if (!r.ok) return setError(r.error ?? "Ça n'a pas marché.");
      return onSaved("Recherche mise à jour ✨");
    }
    // No category chosen: each line gets the one its words suggest (bottes → Chaussures).
    const r = await api<{ created: number; skipped: number }>("/api/vinted/watches", { method: "POST", body: { ...common, text, ...(category ? { category } : {}) } });
    setBusy(false);
    if (!r.ok) return setError(r.error ?? "Ça n'a pas marché.");
    onSaved(`${r.created} recherche${r.created > 1 ? "s" : ""} lancée${r.created > 1 ? "s" : ""} 🎉 Les annonces des 3 derniers jours arrivent dans une minute.`);
  };

  const toggleCondition = (code: string) => setConditions((c) => (c.includes(code) ? c.filter((x) => x !== code) : [...c, code]));

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-[#3b2f2a]/40 backdrop-blur-sm sm:items-center" onClick={onClose}>
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-[28px] bg-[#fffaf6] p-5 pb-8 shadow-2xl sm:rounded-[28px]" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-xl font-bold text-[#3b2f2a]">{watch ? "Modifier la recherche" : "Qu'est-ce que tu cherches ?"}</h2>
          <button onClick={onClose} className="h-9 w-9 rounded-full bg-[#f6e9df] text-lg text-[#7a6557]" aria-label="Fermer">
            ×
          </button>
        </div>

        <textarea
          autoFocus={!watch}
          rows={watch ? 2 : 4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={watch ? "botte cavalière" : "botte cavalière\ndoudoune/puffer patagonia\nveste en cuir"}
          className={field}
        />
        <p className="mt-1.5 text-[12px] leading-snug text-[#9b8778]">
          {watch ? "« doudoune/puffer » cherche les deux mots." : "Une recherche par ligne : tu peux coller toute ta liste. « doudoune/puffer » cherche les deux mots. Un lien Vinted marche aussi."}
        </p>

        <div className="mt-4">
          <label className={label}>Catégorie{watch ? "" : " (sinon je devine)"}</label>
          <div className="flex flex-wrap gap-2">
            {allCategories.map((c) => (
              <button key={c} type="button" onClick={() => setCategory(category === c ? "" : c)} className={`rounded-full px-3.5 py-2 text-[13px] font-semibold ${category === c ? "bg-[#3b2f2a] text-white" : "bg-white text-[#7a6557] ring-1 ring-[#f0dfd3]"}`}>
                {c}
              </button>
            ))}
            <input
              value={allCategories.includes(category) ? "" : category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Autre…"
              className="w-24 rounded-full border border-[#f0dfd3] bg-white px-3.5 py-2 text-[13px] text-[#3b2f2a] outline-none placeholder:text-[#c4b2a6]"
            />
          </div>
        </div>

        <button type="button" onClick={() => setMore(!more)} className="mt-4 text-[13px] font-semibold text-[#0a8f8f]">
          {more ? "− Moins d'options" : `+ Budget${maxPrice ? ` (${minPrice || 0}–${maxPrice} €)` : ""}, taille, état…`}
        </button>

        {more && (
          <div className="mt-3 space-y-4">
            <div>
              <label className={label}>Budget (€, protection acheteur incluse)</label>
              <div className="flex items-center gap-2">
                <input inputMode="decimal" value={minPrice} onChange={(e) => setMinPrice(e.target.value)} className={field} placeholder="1" aria-label="Prix min" />
                <span className="text-[14px] text-[#9b8778]">à</span>
                <input inputMode="decimal" value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} className={field} placeholder="25" aria-label="Prix max" />
              </div>
            </div>
            <div>
              <label className={label}>Tailles</label>
              <input value={sizes} onChange={(e) => setSizes(e.target.value)} className={field} placeholder="38, 39  ou  S, M" />
            </div>

            <div>
              <label className={label}>État (rien de coché = tous)</label>
              <div className="flex flex-wrap gap-2">
                {CONDITIONS.map((c) => {
                  const on = conditions.includes(c.code);
                  return (
                    <button key={c.code} type="button" onClick={() => toggleCondition(c.code)} className={`rounded-full px-3.5 py-2 text-[13px] font-semibold ${on ? "bg-[#0a8f8f] text-white" : "bg-white text-[#7a6557] ring-1 ring-[#f0dfd3]"}`}>
                      {c.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className={label}>À quel point ça doit coller à tes mots</label>
              <div className="grid grid-cols-3 gap-2">
                {MATCH.map((m) => (
                  <button key={m.mode} type="button" onClick={() => setMatchMode(m.mode)} className={`rounded-2xl px-2 py-2.5 text-[13px] font-bold ${matchMode === m.mode ? "bg-[#ff7a90] text-white shadow" : "bg-white text-[#7a6557] ring-1 ring-[#f0dfd3]"}`}>
                    {m.label}
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-[12px] text-[#9b8778]">{MATCH.find((m) => m.mode === matchMode)?.hint}</p>
            </div>

            <div>
              <label className={label}>Mots à éviter</label>
              <input value={excludeWords} onChange={(e) => setExcludeWords(e.target.value)} className={field} placeholder="enfant, fille, abîmé" />
            </div>

          </div>
        )}

        {error && <p className="mt-3 text-sm text-[#d6455d]">{error}</p>}
        <button onClick={save} disabled={busy || lines.length === 0} className="mt-5 w-full rounded-2xl bg-[#0a8f8f] py-3.5 text-[16px] font-bold text-white shadow-md shadow-[#0a8f8f]/25 disabled:opacity-50">
          {busy ? "Je cherche…" : watch ? "Enregistrer" : lines.length > 1 ? `Lancer ${lines.length} recherches` : "Lancer la recherche"}
        </button>
      </div>
    </div>
  );
}
