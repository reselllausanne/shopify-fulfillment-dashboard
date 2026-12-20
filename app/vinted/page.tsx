"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import WatchEditor from "./WatchEditor";
import { ago, api, money, type Hit, type Pace, type Settings, type Watch } from "./types";

type Tab = "feed" | "watches" | "settings";
type View = "new" | "saved" | "bought";

const CONDITION_LABEL: Record<string, string> = { NEW_TAGS: "Neuf étiq.", NEW: "Neuf", VERY_GOOD: "Très bon", GOOD: "Bon", FAIR: "Satisfaisant" };

function Chip({ on, children, onClick }: { on: boolean; children: React.ReactNode; onClick: () => void }) {
  return (
    <button onClick={onClick} className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-[13px] font-semibold transition ${on ? "bg-[#3b2f2a] text-white" : "bg-white text-[#7a6557] ring-1 ring-[#f0dfd3]"}`}>
      {children}
    </button>
  );
}

function HitCard({ hit, fresh, onStatus }: { hit: Hit; fresh: boolean; onStatus: (status: Hit["status"]) => void }) {
  const good = hit.profit !== null && hit.profit > 0;
  return (
    <div className="overflow-hidden rounded-3xl bg-white shadow-[0_6px_24px_-12px_rgba(120,80,50,0.35)] ring-1 ring-[#f6e6da]">
      <a href={hit.itemUrl} target="_blank" rel="noreferrer" className="relative block aspect-[4/5] bg-[#f6e9df]">
        {hit.photoUrl && <img src={hit.photoUrl} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-cover" />}
        {hit.profit !== null && (
          <span className={`absolute left-2 top-2 rounded-full px-2.5 py-1 text-[13px] font-extrabold text-white shadow ${good ? "bg-[#18a46c]" : "bg-[#b9a79a]"}`}>
            {hit.profit > 0 ? "+" : ""}
            {money(hit.profit, hit.refCurrency ?? "EUR")}
          </span>
        )}
        {fresh && <span className="absolute right-2 top-2 rounded-full bg-[#ff7a90] px-2.5 py-1 text-[11px] font-bold text-white shadow">Nouveau</span>}
      </a>
      <div className="p-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[18px] font-extrabold text-[#3b2f2a]">{money(hit.totalPrice, hit.currency)}</span>
          <span className="text-[11px] text-[#b09c8e]">{ago(hit.firstSeenAt)}</span>
        </div>
        <p className="mt-0.5 line-clamp-2 min-h-[2.5em] text-[13px] leading-tight text-[#5a483e]">{hit.title}</p>
        <p className="mt-1 truncate text-[12px] text-[#9b8778]">{[hit.brand, hit.sizeLabel, hit.conditionLabel].filter(Boolean).join(" · ")}</p>
        {hit.refPrice !== null && (
          <p className="mt-1 truncate text-[11px] text-[#9b8778]">
            Se vend ~{money(hit.refPrice, hit.refCurrency ?? "EUR")}
            {hit.refBySize ? " (cette taille)" : ""}
          </p>
        )}
        <p className="mt-1 truncate text-[11px] font-semibold text-[#0a8f8f]">{hit.watchName}</p>
        <a
          href={hit.checkoutUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-2.5 block rounded-2xl bg-[#0a8f8f] py-2.5 text-center text-[14px] font-bold text-white shadow-md shadow-[#0a8f8f]/25 active:scale-[0.98]"
        >
          Acheter
        </a>
        <div className="mt-2 flex gap-1.5 text-[12px] font-semibold">
          <button onClick={() => onStatus(hit.status === "SAVED" ? "NEW" : "SAVED")} className={`w-10 shrink-0 rounded-xl py-2 text-[15px] leading-none ${hit.status === "SAVED" ? "bg-[#ffe1e7] text-[#d6455d]" : "bg-[#faf1ea] text-[#7a6557]"}`} aria-label={hit.status === "SAVED" ? "Ne plus garder" : "Garder"}>
            {hit.status === "SAVED" ? "♥" : "♡"}
          </button>
          <button onClick={() => onStatus(hit.status === "BOUGHT" ? "NEW" : "BOUGHT")} className={`min-w-0 flex-1 rounded-xl py-2 ${hit.status === "BOUGHT" ? "bg-[#d9f5e8] text-[#127a50]" : "bg-[#faf1ea] text-[#7a6557]"}`}>
            {hit.status === "BOUGHT" ? "✓ Acheté" : "Acheté"}
          </button>
          <button onClick={() => onStatus("HIDDEN")} className="min-w-0 flex-1 rounded-xl bg-[#faf1ea] py-2 text-[#7a6557]">
            Masquer
          </button>
        </div>
      </div>
    </div>
  );
}

export default function VintedPage() {
  const [tab, setTab] = useState<Tab>("feed");
  const [view, setView] = useState<View>("new");
  const [sort, setSort] = useState<"recent" | "profit">("recent");
  const [filter, setFilter] = useState<{ category?: string; watchId?: string }>({});
  const [watches, setWatches] = useState<Watch[] | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pace, setPace] = useState<Pace | null>(null);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [editing, setEditing] = useState<Watch | null | "new">(null);
  const [toast, setToast] = useState<string | null>(null);
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const seen = useRef<Set<string> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const say = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  }, []);

  const loadState = useCallback(async () => {
    const r = await api<{ watches: Watch[]; settings: Settings; pace: Pace }>("/api/vinted/state");
    if (!r.ok) return;
    setWatches(r.watches);
    setSettings(r.settings);
    setPace(r.pace);
  }, []);

  const loadHits = useCallback(async () => {
    const q = new URLSearchParams({ view, sort });
    if (filter.watchId) q.set("watchId", filter.watchId);
    if (filter.category) q.set("category", filter.category);
    const r = await api<{ hits: Hit[] }>(`/api/vinted/hits?${q}`);
    if (!r.ok) return;
    if (view === "new") {
      // Listings that appeared since this page was opened get a "Nouveau" mark.
      if (seen.current) {
        const added = r.hits.filter((h) => !seen.current!.has(h.id)).map((h) => h.id);
        if (added.length) setFreshIds((prev) => new Set([...prev, ...added]));
      }
      seen.current = new Set([...(seen.current ?? []), ...r.hits.map((h) => h.id)]);
    }
    setHits(r.hits);
  }, [view, sort, filter]);

  useEffect(() => {
    void loadState();
    const t = setInterval(loadState, 60_000);
    return () => clearInterval(t);
  }, [loadState]);

  useEffect(() => {
    setHits(null);
    void loadHits();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void loadHits();
    }, 20_000);
    return () => clearInterval(t);
  }, [loadHits]);

  useEffect(() => {
    document.title = freshIds.size > 0 ? `(${freshIds.size}) Mes trouvailles Vinted` : "Mes trouvailles Vinted";
  }, [freshIds]);

  const categories = useMemo(() => Array.from(new Set((watches ?? []).map((w) => w.category).filter((c): c is string => Boolean(c)))).sort(), [watches]);
  const currency = settings?.resaleCurrency ?? "EUR";

  const setStatus = async (hit: Hit, status: Hit["status"]) => {
    setHits((list) => (list ?? []).map((h) => (h.id === hit.id ? { ...h, status } : h)).filter((h) => (view === "new" ? h.status === "NEW" : view === "saved" ? h.status === "SAVED" : h.status === "BOUGHT")));
    const r = await api(`/api/vinted/hits/${hit.id}`, { method: "PATCH", body: { status } });
    if (!r.ok) {
      say("Ça n'a pas marché, réessaie.");
      void loadHits();
    }
  };

  const hideAll = async () => {
    if (!hits?.length || !window.confirm(`Masquer ces ${hits.length} annonces ?`)) return;
    const q = new URLSearchParams();
    if (filter.watchId) q.set("watchId", filter.watchId);
    if (filter.category) q.set("category", filter.category);
    await api(`/api/vinted/hits?${q}`, { method: "DELETE" });
    setFreshIds(new Set());
    void loadHits();
    void loadState();
  };

  const toggleWatch = async (w: Watch) => {
    setWatches((list) => (list ?? []).map((x) => (x.id === w.id ? { ...x, enabled: !w.enabled } : x)));
    await api(`/api/vinted/watches/${w.id}`, { method: "PATCH", body: { enabled: !w.enabled } });
    void loadState();
  };

  const checkNow = async (w: Watch) => {
    say("Je vérifie…");
    const r = await api<{ result?: { fresh: number }; skipped?: boolean }>(`/api/vinted/watches/${w.id}/poll`, { method: "POST" });
    if (!r.ok) return say(r.error ?? "Vinted n'a pas répondu.");
    say(r.skipped ? "Déjà vérifié à l'instant ✨" : r.result?.fresh ? `${r.result.fresh} nouvelle${r.result.fresh > 1 ? "s" : ""} annonce${r.result.fresh > 1 ? "s" : ""} 🎉` : "Rien de nouveau pour l'instant");
    void loadState();
    void loadHits();
  };

  const removeWatch = async (w: Watch) => {
    if (!window.confirm(`Supprimer « ${w.name} » et ses annonces ?`)) return;
    await api(`/api/vinted/watches/${w.id}`, { method: "DELETE" });
    if (filter.watchId === w.id) setFilter({});
    void loadState();
    void loadHits();
  };

  const patchSettings = async (body: Record<string, unknown>) => {
    const r = await api("/api/vinted/settings", { method: "PATCH", body });
    if (!r.ok) say("Ça n'a pas marché.");
    await loadState();
  };

  const paceText = pace && watches && watches.some((w) => w.enabled) ? `Je regarde Vinted toutes les ${Math.max(1, Math.round(pace.intervalSec / 60))} min` : "Aucune recherche active";

  return (
    <div className="min-h-screen overflow-x-hidden bg-[#fff7f1] pb-28 text-[#3b2f2a]" style={{ colorScheme: "light" }}>
      <header className="sticky top-0 z-30 bg-[#fff7f1]/90 px-4 pb-3 pt-4 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <div>
            <h1 className="text-[22px] font-extrabold tracking-tight">
              {tab === "feed" ? "Mes trouvailles" : tab === "watches" ? "Mes recherches" : "Réglages"} <span className="align-middle">{tab === "feed" ? "🛍️" : tab === "watches" ? "🔎" : "⚙️"}</span>
            </h1>
            <p className="text-[12px] text-[#9b8778]">{paceText}</p>
          </div>
          <button onClick={() => setEditing("new")} className="rounded-full bg-[#ff7a90] px-4 py-2.5 text-[14px] font-bold text-white shadow-md shadow-[#ff7a90]/30 active:scale-95">
            + Recherche
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4">
        {tab === "feed" && (
          <>
            <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
              <Chip on={!filter.category && !filter.watchId} onClick={() => setFilter({})}>
                Tout
              </Chip>
              {categories.map((c) => (
                <Chip key={`c-${c}`} on={filter.category === c} onClick={() => setFilter({ category: c })}>
                  {c}
                </Chip>
              ))}
              {(watches ?? []).map((w) => (
                <Chip key={w.id} on={filter.watchId === w.id} onClick={() => setFilter({ watchId: w.id })}>
                  {w.name}
                  {w.openHits > 0 ? ` · ${w.openHits}` : ""}
                </Chip>
              ))}
            </div>

            <div className="mb-3 mt-1 flex rounded-full bg-[#f6e9df] p-1 text-[13px] font-semibold">
              {(
                [
                  ["new", "Nouvelles"],
                  ["saved", "♥ Gardées"],
                  ["bought", "Achetées"],
                ] as const
              ).map(([v, text]) => (
                <button key={v} onClick={() => setView(v)} className={`flex-1 whitespace-nowrap rounded-full px-2 py-1.5 ${view === v ? "bg-white text-[#3b2f2a] shadow-sm" : "text-[#9b8778]"}`}>
                  {text}
                </button>
              ))}
            </div>
            <div className="mb-3 flex items-center justify-between text-[13px] font-semibold">
              <button onClick={() => setSort(sort === "recent" ? "profit" : "recent")} className="text-[#0a8f8f]">
                {sort === "recent" ? "↓ Les plus récentes" : "↓ Le plus gros gain"}
              </button>
              {view === "new" && (hits?.length ?? 0) > 0 && (
                <button onClick={hideAll} className="text-[#b09c8e]">
                  Tout masquer
                </button>
              )}
            </div>

            {hits === null || watches === null ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="aspect-[4/7] animate-pulse rounded-3xl bg-[#f6e9df]" />
                ))}
              </div>
            ) : watches.length === 0 ? (
              <div className="mt-10 rounded-[28px] bg-white p-8 text-center shadow-sm ring-1 ring-[#f6e6da]">
                <p className="text-5xl">🧸</p>
                <p className="mt-3 text-[18px] font-bold">Bienvenue !</p>
                <p className="mx-auto mt-1 max-w-sm text-[14px] text-[#7a6557]">Crée ta première recherche : colle un lien Vinted ou écris ce que tu cherches. Je surveille les nouvelles annonces et je te montre les bonnes affaires.</p>
                <button onClick={() => setEditing("new")} className="mt-5 rounded-2xl bg-[#0a8f8f] px-6 py-3 text-[15px] font-bold text-white shadow-md shadow-[#0a8f8f]/25">
                  Créer une recherche
                </button>
              </div>
            ) : hits.length === 0 ? (
              <div className="mt-10 text-center">
                <p className="text-5xl">{view === "new" ? "🌙" : view === "saved" ? "💗" : "📦"}</p>
                <p className="mt-3 text-[15px] text-[#7a6557]">{view === "new" ? "Rien de nouveau pour l'instant. Je continue de regarder." : view === "saved" ? "Les annonces que tu gardes apparaîtront ici." : "Tes achats apparaîtront ici."}</p>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {hits.map((h) => (
                  <HitCard key={h.id} hit={h} fresh={freshIds.has(h.id)} onStatus={(s) => setStatus(h, s)} />
                ))}
              </div>
            )}
          </>
        )}

        {tab === "watches" && (
          <div className="space-y-3">
            {(watches ?? []).length === 0 && <p className="mt-10 text-center text-[15px] text-[#7a6557]">Pas encore de recherche. Appuie sur « + Recherche ».</p>}
            {(watches ?? []).map((w) => (
              <div key={w.id} className={`rounded-3xl bg-white p-4 shadow-sm ring-1 ring-[#f6e6da] ${w.enabled ? "" : "opacity-60"}`}>
                <div className="flex items-start gap-3">
                  {w.stockxImage ? <img src={w.stockxImage} alt="" className="h-12 w-16 shrink-0 rounded-xl bg-[#faf1ea] object-contain" /> : <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#fdeee4] text-xl">🔎</div>}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[16px] font-bold">{w.name}</p>
                    <p className="truncate text-[13px] text-[#9b8778]">
                      {w.category ? `${w.category} · ` : ""}« {w.query} »
                    </p>
                  </div>
                  <button onClick={() => toggleWatch(w)} role="switch" aria-checked={w.enabled} aria-label={w.enabled ? "Mettre en pause" : "Activer"} className={`relative h-7 w-12 shrink-0 rounded-full transition ${w.enabled ? "bg-[#0a8f8f]" : "bg-[#e2d3c7]"}`}>
                    <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${w.enabled ? "left-[22px]" : "left-0.5"}`} />
                  </button>
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5 text-[12px] font-semibold text-[#7a6557]">
                  {w.maxPrice !== null && <span className="rounded-full bg-[#faf1ea] px-2.5 py-1">≤ {money(w.maxPrice, "EUR")}</span>}
                  {w.sizes.length > 0 && <span className="rounded-full bg-[#faf1ea] px-2.5 py-1">T. {w.sizes.join(", ")}</span>}
                  {w.conditions.length > 0 && <span className="rounded-full bg-[#faf1ea] px-2.5 py-1">{w.conditions.map((c) => CONDITION_LABEL[c] ?? c).join(", ")}</span>}
                  {w.resaleMode === "VINTED" && (
                    <span className="rounded-full bg-[#e3f5f3] px-2.5 py-1 text-[#0a6f6f]">{w.refPrices?.fallback ? `Prix habituel ~${money(w.refPrices.fallback, "EUR")}` : w.lastOkAt ? "Prix habituel : pas assez d'annonces" : "Prix habituel : en cours"}</span>
                  )}
                  {w.resaleMode === "STOCKX" && <span className="rounded-full bg-[#e3f5f3] px-2.5 py-1 text-[#0a6f6f]">StockX {w.refPrices?.fallback ? `~${money(w.refPrices.fallback, w.refPrices.currency)}` : ""}</span>}
                  {w.resaleMode === "MANUAL" && w.resalePrice !== null && <span className="rounded-full bg-[#e3f5f3] px-2.5 py-1 text-[#0a6f6f]">Revente {money(w.resalePrice, currency)}</span>}
                  {w.resaleMode !== "NONE" && w.minProfit !== null && <span className="rounded-full bg-[#d9f5e8] px-2.5 py-1 text-[#127a50]">Gain ≥ {money(w.minProfit, currency)}</span>}
                  {w.openHits > 0 && <span className="rounded-full bg-[#ffe1e7] px-2.5 py-1 text-[#d6455d]">{w.openHits} annonce{w.openHits > 1 ? "s" : ""}</span>}
                </div>
                {w.lastError ? <p className="mt-2 text-[12px] text-[#d6455d]">Dernière vérification ratée ({ago(w.lastPolledAt)}). Je réessaie toute seule.</p> : <p className="mt-2 text-[12px] text-[#b09c8e]">Vérifiée {ago(w.lastOkAt)}</p>}
                <div className="mt-3 grid grid-cols-4 gap-2 text-[13px] font-semibold">
                  <button onClick={() => { setFilter({ watchId: w.id }); setView("new"); setTab("feed"); }} className="rounded-xl bg-[#faf1ea] py-2 text-[#3b2f2a]">
                    Voir
                  </button>
                  <button onClick={() => checkNow(w)} className="rounded-xl bg-[#faf1ea] py-2 text-[#3b2f2a]">
                    Vérifier
                  </button>
                  <button onClick={() => setEditing(w)} className="rounded-xl bg-[#faf1ea] py-2 text-[#3b2f2a]">
                    Modifier
                  </button>
                  <button onClick={() => removeWatch(w)} className="rounded-xl bg-[#faf1ea] py-2 text-[#d6455d]">
                    Supprimer
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === "settings" && settings && (
          <div className="space-y-3">
            <div className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-[#f6e6da]">
              <p className="text-[16px] font-bold">Notifications sur le téléphone 🔔</p>
              {settings.ntfyTopic ? (
                <>
                  <ol className="mt-2 list-decimal space-y-1 pl-5 text-[14px] text-[#5a483e]">
                    <li>
                      Installe l'app gratuite <b>ntfy</b> (
                      <a className="font-semibold text-[#0a8f8f] underline" href="https://apps.apple.com/app/ntfy/id1625396347" target="_blank" rel="noreferrer">
                        iPhone
                      </a>{" "}
                      ·{" "}
                      <a className="font-semibold text-[#0a8f8f] underline" href="https://play.google.com/store/apps/details?id=io.heckel.ntfy" target="_blank" rel="noreferrer">
                        Android
                      </a>
                      ).
                    </li>
                    <li>Dans l'app, appuie sur « + » et colle ce nom de sujet :</li>
                  </ol>
                  <button
                    onClick={() => {
                      void navigator.clipboard?.writeText(settings.ntfyTopic ?? "");
                      say("Copié ✨");
                    }}
                    className="mt-2 w-full truncate rounded-2xl bg-[#faf1ea] px-4 py-3 text-left font-mono text-[14px]"
                  >
                    {settings.ntfyTopic} <span className="float-right font-sans text-[12px] font-semibold text-[#0a8f8f]">Copier</span>
                  </button>
                  <p className="mt-2 text-[13px] text-[#9b8778]">Chaque nouvelle annonce arrive avec un bouton « Acheter ». Garde ce nom pour toi.</p>
                  <button onClick={() => patchSettings({ notifications: false })} className="mt-3 text-[13px] font-semibold text-[#d6455d]">
                    Désactiver les notifications
                  </button>
                </>
              ) : (
                <>
                  <p className="mt-1 text-[14px] text-[#7a6557]">Reçois chaque nouvelle trouvaille sur ton téléphone, avec le bouton pour acheter.</p>
                  <button onClick={() => patchSettings({ notifications: true })} className="mt-3 rounded-2xl bg-[#0a8f8f] px-5 py-3 text-[14px] font-bold text-white">
                    Activer
                  </button>
                </>
              )}
            </div>

            <div className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-[#f6e6da]">
              <p className="text-[16px] font-bold">Calcul du gain 💸</p>
              <p className="mt-1 text-[13px] text-[#9b8778]">Gain = prix de revente − prix de l'annonce (protection acheteur incluse) − livraison.</p>
              <label className="mt-3 block text-[13px] font-semibold text-[#7a6557]">
                Livraison que je paie en moyenne par achat (€)
                <input
                  inputMode="decimal"
                  defaultValue={settings.shippingEur}
                  onBlur={(e) => Number(e.target.value.replace(",", ".")) !== settings.shippingEur && patchSettings({ shippingEur: e.target.value })}
                  className="mt-1.5 w-full rounded-2xl border border-[#f0dfd3] bg-white px-3 py-3 text-[15px] text-[#3b2f2a]"
                />
              </label>
              {settings.resaleCurrency === "CHF" && settings.eurChfRate && <p className="mt-2 text-[12px] text-[#b09c8e]">1 € = {settings.eurChfRate.toFixed(3)} CHF aujourd'hui</p>}
            </div>

            <div className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-[#f6e6da]">
              <p className="text-[16px] font-bold">Rythme ⏱️</p>
              <p className="mt-1 text-[14px] text-[#7a6557]">
                {paceText}. Plus il y a de recherches actives, plus le tour est long : mets en pause celles qui ne servent plus.
              </p>
              {pace && (
                <p className="mt-1 text-[12px] text-[#b09c8e]">
                  {pace.pollsToday} vérifications aujourd'hui sur {pace.maxPollsPerDay}
                </p>
              )}
            </div>

            <button
              onClick={async () => {
                await fetch("/api/auth/logout", { method: "POST" });
                window.location.href = "/login?callbackUrl=/vinted";
              }}
              className="w-full rounded-2xl bg-white py-3 text-[14px] font-semibold text-[#9b8778] ring-1 ring-[#f6e6da]"
            >
              Se déconnecter
            </button>
          </div>
        )}
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-[#f3e3d7] bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur">
        <div className="mx-auto grid max-w-md grid-cols-3">
          {(
            [
              ["feed", "🛍️", "Trouvailles"],
              ["watches", "🔎", "Recherches"],
              ["settings", "⚙️", "Réglages"],
            ] as const
          ).map(([t, icon, text]) => (
            <button
              key={t}
              onClick={() => {
                setTab(t);
                if (t === "feed") setFreshIds(new Set());
              }}
              className={`relative flex flex-col items-center gap-0.5 py-2.5 text-[11px] font-semibold ${tab === t ? "text-[#0a8f8f]" : "text-[#b09c8e]"}`}
            >
              <span className="text-[20px] leading-none">{icon}</span>
              {text}
              {t === "feed" && freshIds.size > 0 && tab !== "feed" && <span className="absolute right-[28%] top-1.5 h-4 min-w-4 rounded-full bg-[#ff7a90] px-1 text-[10px] leading-4 text-white">{freshIds.size}</span>}
            </button>
          ))}
        </div>
      </nav>

      {toast && <div className="fixed inset-x-0 bottom-24 z-[60] mx-auto w-fit max-w-[90vw] rounded-full bg-[#3b2f2a] px-5 py-3 text-[14px] font-semibold text-white shadow-xl">{toast}</div>}

      {editing && (
        <WatchEditor
          watch={editing === "new" ? null : editing}
          categories={categories}
          currency={currency}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            say(message);
            void loadState();
            void loadHits();
          }}
        />
      )}
    </div>
  );
}
