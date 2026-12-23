"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import WatchEditor from "./WatchEditor";
import { ago, api, listedAgo, money, type Hit, type Pace, type Settings, type Watch } from "./types";

type Tab = "feed" | "watches" | "settings";
type View = "new" | "saved" | "bought";

const CONDITION_LABEL: Record<string, string> = { NEW_TAGS: "Neuf étiq.", NEW: "Neuf", VERY_GOOD: "Très bon", GOOD: "Bon", FAIR: "Satisfaisant" };

function Chip({ on, children, onClick }: { on: boolean; children: React.ReactNode; onClick: () => void }) {
  // After a reload the chosen chip may sit far right in the row: bring it into view.
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (on) ref.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [on]);
  return (
    <button ref={ref} onClick={onClick} className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-[13px] font-semibold transition ${on ? "bg-[#3b2f2a] text-white" : "bg-white text-[#7a6557] ring-1 ring-[#f0dfd3]"}`}>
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
          <span className="text-[11px] text-[#b09c8e]" title="Mise en ligne (estimée)">{listedAgo(hit.listedAt)}</span>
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
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [filter, setFilter] = useState<{ category?: string; watchId?: string }>({});
  const [watches, setWatches] = useState<Watch[] | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pace, setPace] = useState<Pace | null>(null);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [editing, setEditing] = useState<Watch | null | "new">(null);
  const [toast, setToast] = useState<string | null>(null);
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  // Tab, list and chip live in the address: reloading the page keeps her where she was.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const t = q.get("tab");
    if (t === "watches" || t === "settings") setTab(t);
    const v = q.get("view");
    if (v === "saved" || v === "bought") setView(v);
    const w = q.get("w");
    const c = q.get("cat");
    if (w) setFilter({ watchId: w });
    else if (c) setFilter({ category: c });
    setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const q = new URLSearchParams();
    if (tab !== "feed") q.set("tab", tab);
    if (view !== "new") q.set("view", view);
    if (filter.watchId) q.set("w", filter.watchId);
    else if (filter.category) q.set("cat", filter.category);
    const s = q.toString();
    window.history.replaceState(null, "", s ? `?${s}` : window.location.pathname);
  }, [ready, tab, view, filter]);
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

  const hitsUrl = useCallback(
    (before?: string) => {
      const q = new URLSearchParams({ view });
      if (filter.watchId) q.set("watchId", filter.watchId);
      if (filter.category) q.set("category", filter.category);
      if (before) q.set("before", before);
      return `/api/vinted/hits?${q}`;
    },
    [view, filter]
  );

  const loadHits = useCallback(async () => {
    const r = await api<{ hits: Hit[]; more: boolean }>(hitsUrl());
    if (!r.ok) return;
    if (view === "new") {
      // Listings that appeared since this page was opened get a "Nouveau" mark.
      if (seen.current) {
        const added = r.hits.filter((h) => !seen.current!.has(h.itemId)).map((h) => h.itemId);
        if (added.length) setFreshIds((prev) => new Set([...prev, ...added]));
      }
      seen.current = new Set([...(seen.current ?? []), ...r.hits.map((h) => h.itemId)]);
    }
    // Keep what "Voir plus" already loaded under the refreshed first page.
    setHits((prev) => {
      const top = new Set(r.hits.map((h) => h.itemId));
      const oldest = r.hits[r.hits.length - 1]?.listedAt;
      const tail = prev && oldest ? prev.filter((h) => !top.has(h.itemId) && h.listedAt < oldest) : [];
      if (tail.length === 0) setMore(r.more);
      return [...r.hits, ...tail];
    });
  }, [hitsUrl, view]);

  const loadMore = async () => {
    const last = hits?.[hits.length - 1];
    if (!last) return;
    setLoadingMore(true);
    const r = await api<{ hits: Hit[]; more: boolean }>(hitsUrl(last.listedAt));
    setLoadingMore(false);
    if (!r.ok) return;
    setHits((prev) => {
      const have = new Set((prev ?? []).map((h) => h.itemId));
      return [...(prev ?? []), ...r.hits.filter((h) => !have.has(h.itemId))];
    });
    setMore(r.more && r.hits.length > 0);
  };

  useEffect(() => {
    void loadState();
    const t = setInterval(loadState, 60_000);
    return () => clearInterval(t);
  }, [loadState]);

  // Opening or reloading the page checks Vinted now; the listings found arrive over the next minute.
  const [refreshing, setRefreshing] = useState(false);
  const refreshUntil = useRef(0);
  useEffect(() => {
    void api<{ started: number }>("/api/vinted/refresh", { method: "POST" }).then((r) => {
      if (r.ok && r.started > 0) {
        refreshUntil.current = Date.now() + 90_000;
        setRefreshing(true);
        setTimeout(() => setRefreshing(false), 90_000);
      }
    });
  }, []);

  useEffect(() => {
    if (!ready) return;
    setHits(null);
    void loadHits();
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      // Every 5 s while a check runs, every 30 s otherwise.
      if (Date.now() < refreshUntil.current || Date.now() % 30_000 < 5_000) void loadHits();
    }, 5_000);
    return () => clearInterval(t);
  }, [loadHits, ready]);

  useEffect(() => {
    document.title = freshIds.size > 0 ? `(${freshIds.size}) Mes trouvailles Vinted` : "Mes trouvailles Vinted";
  }, [freshIds]);

  // A search deleted since the address was saved: back to everything.
  useEffect(() => {
    if (watches && filter.watchId && !watches.some((w) => w.id === filter.watchId)) setFilter({});
  }, [watches, filter.watchId]);

  const categories = useMemo(() => Array.from(new Set((watches ?? []).map((w) => w.category).filter((c): c is string => Boolean(c)))).sort(), [watches]);
  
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
    await api(hitsUrl(), { method: "DELETE" });
    setFreshIds(new Set());
    void loadHits();
    void loadState();
  };

  const toggleWatch = async (w: Watch) => {
    setWatches((list) => (list ?? []).map((x) => (x.id === w.id ? { ...x, enabled: !w.enabled } : x)));
    await api(`/api/vinted/watches/${w.id}`, { method: "PATCH", body: { enabled: !w.enabled } });
    void loadState();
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

  const paceText = !pace || !watches || !watches.some((w) => w.enabled)
    ? "Aucune recherche active"
    : refreshing
      ? "Je regarde Vinted… 🔎"
      : pace.quiet
        ? `Pause la nuit, je reprends à ${pace.quietHours?.to ?? 7} h 😴`
        : `Mis à jour toutes les ${Math.max(1, Math.round(pace.intervalSec / 60))} min · recharge la page pour vérifier`;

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
                  ["new", pace ? `${pace.historyHours} dernières h` : "Nouvelles"],
                  ["saved", "♥ Gardées"],
                  ["bought", "Achetées"],
                ] as const
              ).map(([v, text]) => (
                <button key={v} onClick={() => setView(v)} className={`flex-1 whitespace-nowrap rounded-full px-2 py-1.5 ${view === v ? "bg-white text-[#3b2f2a] shadow-sm" : "text-[#9b8778]"}`}>
                  {text}
                </button>
              ))}
            </div>
            {view === "new" && (hits?.length ?? 0) > 0 && (
              <div className="mb-3 text-right text-[13px] font-semibold">
                <button onClick={hideAll} className="text-[#b09c8e]">
                  Tout masquer
                </button>
              </div>
            )}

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
                <p className="mx-auto mt-1 max-w-sm text-[14px] text-[#7a6557]">Écris ce que tu cherches (ou colle toute ta liste) : je surveille Vinted et je te montre chaque nouvelle annonce dès qu'elle sort.</p>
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
                  <HitCard key={h.id} hit={h} fresh={freshIds.has(h.itemId)} onStatus={(s) => setStatus(h, s)} />
                ))}
                {more && (
                  <button onClick={loadMore} disabled={loadingMore} className="col-span-full mt-2 rounded-2xl bg-white py-3 text-[14px] font-semibold text-[#0a8f8f] ring-1 ring-[#f6e6da] disabled:opacity-50">
                    {loadingMore ? "Un instant…" : "Voir plus"}
                  </button>
                )}
              </div>
            )}
          </>
        )}

        {tab === "watches" && (
          <div className="space-y-3">
            {(watches ?? []).length === 0 && <p className="mt-10 text-center text-[15px] text-[#7a6557]">Pas encore de recherche. Appuie sur « + Recherche ».</p>}
            {(watches ?? []).map((w) => (
              <div key={w.id} className={`rounded-3xl bg-white p-3.5 shadow-sm ring-1 ring-[#f6e6da] ${w.enabled ? "" : "opacity-60"}`}>
                <div className="flex items-center gap-3">
                  <button onClick={() => { setFilter({ watchId: w.id }); setView("new"); setTab("feed"); }} className="min-w-0 flex-1 text-left">
                    <p className="truncate text-[16px] font-bold">
                      {w.name}
                    </p>
                    <p className="truncate text-[12px] text-[#9b8778]">
                      {[
                        w.category,
                        w.openHits > 0 ? `${w.openHits} nouvelle${w.openHits > 1 ? "s" : ""}` : null,
                        w.lastError ? "dernière vérification ratée, je réessaie" : `vérifiée ${ago(w.lastOkAt)}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </button>
                  <button onClick={() => toggleWatch(w)} role="switch" aria-checked={w.enabled} aria-label={w.enabled ? "Mettre en pause" : "Activer"} className={`relative h-7 w-12 shrink-0 rounded-full transition ${w.enabled ? "bg-[#0a8f8f]" : "bg-[#e2d3c7]"}`}>
                    <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${w.enabled ? "left-[22px]" : "left-0.5"}`} />
                  </button>
                </div>
                {(() => {
                  const chips = [
                    w.maxPrice !== null ? (w.minPrice ? `${money(w.minPrice, "EUR")}–${money(w.maxPrice, "EUR")}` : `≤ ${money(w.maxPrice, "EUR")}`) : null,
                    w.sizes.length > 0 ? `T. ${w.sizes.join(", ")}` : null,
                    w.conditions.length > 0 ? w.conditions.map((c) => CONDITION_LABEL[c] ?? c).join(", ") : null,
                    w.matchMode !== "SOME" ? (w.matchMode === "ANY" ? "Très large" : "Précis") : null,
                    w.excludeWords.length > 0 ? `sans ${w.excludeWords.join(", ")}` : null,
                    w.variants.length > 1 ? `${w.variants.length} variantes` : null,
                  ].filter((c): c is string => Boolean(c));
                  return chips.length === 0 ? null : (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[12px] font-semibold text-[#7a6557]">
                      {chips.map((c) => (
                        <span key={c} className="rounded-full bg-[#faf1ea] px-2.5 py-1">
                          {c}
                        </span>
                      ))}
                    </div>
                  );
                })()}
                <div className="mt-2.5 flex gap-4 text-[13px] font-semibold">
                  <button onClick={() => setEditing(w)} className="text-[#0a8f8f]">
                    Modifier
                  </button>
                  <button onClick={() => removeWatch(w)} className="ml-auto text-[#d6455d]">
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
                  <p className="mt-2 text-[13px] text-[#9b8778]">C'est tout : chaque nouvel article arrive sur ton téléphone avec un bouton « Acheter » (s'il y en a beaucoup d'un coup, un seul message les regroupe). Garde ce nom pour toi.</p>
                  <button onClick={() => patchSettings({ notifications: false })} className="mt-3 text-[13px] font-semibold text-[#d6455d]">
                    Désactiver les notifications
                  </button>
                </>
              ) : (
                <>
                  <p className="mt-1 text-[14px] text-[#7a6557]">Reçois chaque nouvel article sur ton téléphone, avec le bouton pour acheter.</p>
                  <button onClick={() => patchSettings({ notifications: true })} className="mt-3 rounded-2xl bg-[#0a8f8f] px-5 py-3 text-[14px] font-bold text-white">
                    Activer
                  </button>
                </>
              )}
            </div>

            <div className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-[#f6e6da]">
              <p className="text-[16px] font-bold">Mises à jour ⏱️</p>
              <p className="mt-1 text-[14px] text-[#7a6557]">
                Je regarde Vinted toutes les {pace ? Math.max(1, Math.round(pace.intervalSec / 60)) : 10} min de {pace?.quietHours?.to ?? 7} h à {pace?.quietHours?.from ?? 1} h. Pour vérifier tout de suite, recharge la page.
              </p>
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
