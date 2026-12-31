"use client";

import { useEffect, useMemo, useState } from "react";
import type { AubonneOpportunities } from "@/lib/aubonne/opportunity";
import type { DemandTier } from "@/lib/aubonne/verdict";
import { BoughtAtAubonne } from "./_components/BoughtAtAubonne";
import { BuyerWaitNote } from "./_components/BuyerWaitNote";

type Size = { gtin: string; sizeEu: string | null; level: string; nikeModifiedAt: string | null };
type Card = {
  styleColor: string;
  name: string | null;
  imageUrl: string | null;
  lastCheckedAt: string;
  sizes: Size[];
};
type Scan = {
  id: string;
  startedAt: string | null;
  finishedAt: string | null;
  cursor: number;
  total: number;
  found: number;
  errors: number;
};

const LEVEL_CLASS: Record<string, string> = {
  HIGH: "bg-emerald-600 text-white",
  MEDIUM: "bg-sky-600 text-white",
  LOW: "bg-amber-500 text-black",
  OOS: "bg-zinc-700 text-zinc-300",
};

function StockTab() {
  const [q, setQ] = useState("");
  const [styles, setStyles] = useState<Card[]>([]);
  const [scans, setScans] = useState<Scan[]>([]);
  const [inStock, setInStock] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/aubonne/stock?q=${encodeURIComponent(q)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (stop) return;
        setStyles(data.styles || []);
        setScans(data.scans || []);
        setInStock(data.inStock || 0);
        setError("");
      } catch (err) {
        if (!stop) setError(err instanceof Error ? err.message : "load failed");
      }
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [q]);

  const fresh = useMemo(() => {
    const times = styles.map((s) => s.lastCheckedAt).sort();
    return times.at(-1) || null;
  }, [styles]);

  return (
    <div>
        <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
          <div>
            <p className="text-sm text-zinc-400">
              {inStock} modèles avec au moins une pointure. Niveau Nike, pas un nombre de paires.
              {fresh ? ` Dernier check ${new Date(fresh).toLocaleString("fr-CH")}.` : ""}
            </p>
          </div>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="style ou nom"
            className="bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-sm w-64"
          />
        </div>
        <div className="flex flex-wrap gap-3 text-xs text-zinc-400 mb-4">
          {scans.map((s) => (
            <span key={s.id}>
              {s.id}: {s.finishedAt ? "fait" : "en cours"} {s.cursor}/{s.total} · vus {s.found} · err {s.errors}
            </span>
          ))}
        </div>
        {error ? <p className="text-red-400 mb-4">{error}</p> : null}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {styles.map((card) => (
            <article key={card.styleColor} className="bg-zinc-900 border border-zinc-800 rounded-lg p-3 flex gap-3">
              {card.imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={card.imageUrl} alt="" className="w-20 h-20 object-contain bg-white rounded" />
              ) : (
                <div className="w-20 h-20 bg-zinc-800 rounded" />
              )}
              <div className="min-w-0">
                <div className="font-medium truncate">{card.name || card.styleColor}</div>
                <div className="text-xs text-zinc-400 mb-2">{card.styleColor}</div>
                <div className="flex flex-wrap gap-1">
                  {card.sizes
                    .slice()
                    .sort((a, b) => (parseFloat(a.sizeEu || "999") || 999) - (parseFloat(b.sizeEu || "999") || 999))
                    .map((size) => (
                    <span
                      key={size.gtin}
                      className={`text-[11px] px-1.5 py-0.5 rounded ${LEVEL_CLASS[size.level] || "bg-zinc-700"}`}
                      title={size.nikeModifiedAt || ""}
                    >
                      {size.sizeEu ? `EU ${size.sizeEu}` : "taille ?"} {size.level}
                    </span>
                  ))}
                </div>
              </div>
            </article>
          ))}
        </div>
    </div>
  );
}

type Opp = AubonneOpportunities & { ok: true };
type Tab = "now" | "visit" | "sales" | "stock";

const TIER_LABEL: Record<DemandTier, string> = {
  COMMANDE: "commande en attente",
  FORTE: "se vend bien",
  MOYENNE: "se vend un peu",
  FAIBLE: "peu de ventes",
  AUCUNE: "jamais vendu",
};

const TIER_CLASS: Record<DemandTier, string> = {
  COMMANDE: "bg-emerald-600 text-white",
  FORTE: "bg-emerald-800 text-emerald-100",
  MOYENNE: "bg-sky-800 text-sky-100",
  FAIBLE: "bg-zinc-700 text-zinc-200",
  AUCUNE: "bg-zinc-800 text-zinc-400",
};

const CHANNEL: Record<string, string> = { GALAXUS: "Galaxus", SHOPIFY: "Shopify", DECATHLON: "Decathlon" };
const money = (n: number | null | undefined) => (n == null ? "–" : `${Math.round(n)} CHF`);
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("fr-CH") : "–");

function NowTab({ data }: { data: Opp }) {
  if (!data.openOrders.length) {
    return <p className="text-sm text-zinc-400">Aucune commande en attente dont la paire est en stock chez Nike Aubonne.</p>;
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-zinc-400">
        Vendues, rien d&apos;acheté ni d&apos;expédié, et la paire est en rayon à Aubonne. Le niveau Nike n&apos;est pas un nombre de paires : LOW peut
        vouloir dire une seule.
      </p>
      <div className="overflow-x-auto rounded border border-zinc-800">
        <table className="w-full text-sm">
          <thead className="bg-zinc-900 text-left text-xs text-zinc-400">
            <tr>
              <th className="px-2 py-2">Vendue le</th>
              <th className="px-2 py-2">Commande</th>
              <th className="px-2 py-2">Article</th>
              <th className="px-2 py-2">Taille</th>
              <th className="px-2 py-2">Nike Aubonne</th>
              <th className="px-2 py-2">Vendue</th>
              <th className="px-2 py-2">StockX</th>
              <th className="px-2 py-2">Livrer avant</th>
              <th className="px-2 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800">
            {data.openOrders.map((o) => (
              <tr key={`${o.channel}-${o.ref}-${o.gtin}`}>
                <td className="px-2 py-2">{day(o.at)}</td>
                <td className="px-2 py-2">
                  {CHANNEL[o.channel]} {o.ref}
                  <div className="text-xs text-zinc-500">{o.note}</div>
                  <BuyerWaitNote until={o.buyerWaitsUntil} shopify={o.channel === "SHOPIFY"} />
                </td>
                <td className="px-2 py-2">{o.name ?? o.styleColor}</td>
                <td className="px-2 py-2">{o.sizeEu ?? o.size ?? "?"}</td>
                <td className="px-2 py-2">
                  {o.level}
                  <div className="text-xs text-zinc-500">vu le {day(o.levelCheckedAt)}</div>
                </td>
                <td className="px-2 py-2">{money(o.priceChf)}</td>
                <td className="px-2 py-2">{money(o.stockxCostChf)}</td>
                <td className="px-2 py-2">{day(o.deadline)}</td>
                <td className="space-y-1 px-2 py-2">
                  {o.lineId ? <BoughtAtAubonne lineId={o.lineId} /> : null}
                  <a className="text-sky-400 underline" href={`/aubonne/scanner?code=${o.gtin}`}>
                    prix max
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function VisitTab({ data }: { data: Opp }) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return data.visit.filter(
      (v) =>
        (all || v.bestMaxBuyChf != null) &&
        (!needle || v.styleColor.toLowerCase().includes(needle) || (v.name ?? "").toLowerCase().includes(needle))
    );
  }, [data.visit, q, all]);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-zinc-400 flex-1 min-w-[16rem]">
          Ce qu&apos;Aubonne a en rayon, classé par nos ventes ({data.lookbackDays} j). Pour chaque taille : le prix d&apos;étiquette maximum pour
          acheter. Au-dessus, on l&apos;achète sur StockX quand elle se vend.
        </p>
        <label className="text-sm text-zinc-300 flex items-center gap-1">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> tout afficher
        </label>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="style ou nom"
          className="bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-sm w-56"
        />
      </div>
      <p className="text-xs text-zinc-500">{rows.length} modèles</p>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {rows.map((v) => (
          <article key={v.styleColor} className="bg-zinc-900 border border-zinc-800 rounded-lg p-3 flex gap-3">
            {v.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={v.imageUrl} alt="" className="w-20 h-20 object-contain bg-white rounded" />
            ) : (
              <div className="w-20 h-20 bg-zinc-800 rounded" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <div className="font-medium leading-tight">{v.name || v.styleColor}</div>
                <span className={`shrink-0 text-[11px] px-1.5 py-0.5 rounded ${TIER_CLASS[v.bestTier]}`}>{TIER_LABEL[v.bestTier]}</span>
              </div>
              <div className="text-xs text-zinc-400 mb-2">
                {v.styleColor} · vendu {v.styleSales}× ce coloris, {v.modelSales}× ce modèle
                {v.openOrders ? ` · ${v.openOrders} commande(s) en attente` : ""}
              </div>
              <div className="flex flex-wrap gap-1">
                {v.sizes.map((s) => (
                  <a
                    key={s.gtin}
                    href={`/aubonne/scanner?code=${s.gtin}`}
                    className={`text-[11px] px-1.5 py-0.5 rounded border ${
                      s.openOrders ? "border-emerald-500 text-emerald-200" : s.maxBuyChf != null ? "border-zinc-600 text-zinc-200" : "border-zinc-800 text-zinc-500"
                    }`}
                    title={`StockX ${money(s.stockxCostChf)} · ${s.level}`}
                  >
                    EU {s.sizeEu ?? "?"} · {s.maxBuyChf != null ? `≤ ${s.maxBuyChf}` : s.maxPotentialChf != null ? `pot. ≤ ${s.maxPotentialChf}` : "non"}
                    {s.sizeSales ? ` · ${s.sizeSales}×` : ""}
                  </a>
                ))}
              </div>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}

function SalesTab({ data }: { data: Opp }) {
  const by = data.summary.salesByChannel;
  return (
    <div className="space-y-2">
      <p className="text-sm text-zinc-400">
        Nos ventes des {data.lookbackDays} derniers jours dont la paire (même code-barres) est en rayon à Aubonne aujourd&apos;hui :{" "}
        {data.summary.salesUnits} paires (Galaxus {by.GALAXUS}, Shopify {by.SHOPIFY}, Decathlon {by.DECATHLON}).
      </p>
      <div className="overflow-x-auto rounded border border-zinc-800">
        <table className="w-full text-sm">
          <thead className="bg-zinc-900 text-left text-xs text-zinc-400">
            <tr>
              <th className="px-2 py-2">Date</th>
              <th className="px-2 py-2">Commande</th>
              <th className="px-2 py-2">Article</th>
              <th className="px-2 py-2">Taille</th>
              <th className="px-2 py-2">Prix</th>
              <th className="px-2 py-2">Nike Aubonne</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800">
            {data.sales.map((s, i) => (
              <tr key={`${s.channel}-${s.ref}-${s.gtin}-${i}`}>
                <td className="px-2 py-2">{day(s.at)}</td>
                <td className="px-2 py-2">
                  {CHANNEL[s.channel]} {s.ref}
                </td>
                <td className="px-2 py-2">{s.name ?? s.styleColor}</td>
                <td className="px-2 py-2">{s.sizeEu ?? s.size ?? "?"}</td>
                <td className="px-2 py-2">
                  {money(s.priceChf)}
                  <span className="text-xs text-zinc-500"> {s.channel === "GALAXUS" ? "HT" : "TTC"}</span>
                </td>
                <td className="px-2 py-2">{s.level}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function AubonnePage() {
  const [data, setData] = useState<Opp | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab | null>(null);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const res = await fetch("/api/aubonne/opportunities", { cache: "no-store" });
        const json = await res.json();
        if (stop) return;
        if (!json.ok) throw new Error(json.error || String(res.status));
        setData(json as Opp);
        setError("");
        setTab((t) => t ?? ((json as Opp).openOrders.length ? "now" : "visit"));
      } catch (err) {
        if (!stop) {
          setError(err instanceof Error ? err.message : "chargement impossible");
          setTab((t) => t ?? "stock");
        }
      }
    };
    load();
    const timer = setInterval(load, 5 * 60_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);

  const tabs: Array<{ id: Tab; label: string }> = [
    { id: "now", label: `À acheter maintenant${data ? ` (${data.openOrders.length})` : ""}` },
    { id: "visit", label: "Liste de visite" },
    { id: "sales", label: `Nos ventes dispo à Aubonne${data ? ` (${data.summary.salesUnits})` : ""}` },
    { id: "stock", label: "Stock Nike" },
  ];

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100 px-4 py-6">
      <div className="max-w-6xl mx-auto space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">Nike Factory Store Aubonne</h1>
            <p className="text-sm text-zinc-400">
              {data
                ? `${data.summary.storeStyles} modèles, ${data.summary.storeSizes} tailles en rayon. Ce n'est pas notre stock : rien n'est réservé.`
                : "Chargement…"}
            </p>
          </div>
          <a href="/aubonne/photo" className="rounded-lg bg-sky-700 px-4 py-3 text-sm font-medium text-white">
              Photo étiquettes
            </a>
            <a href="/aubonne/scanner" className="rounded-lg bg-emerald-600 px-4 py-3 text-sm font-medium text-white">
            Ouvrir le scanner
          </a>
        </div>
        {error ? <p className="text-sm text-red-400">{error}</p> : null}
        <nav className="flex flex-wrap gap-2 border-b border-zinc-800 pb-2">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded px-3 py-1.5 text-sm ${tab === t.id ? "bg-zinc-100 text-zinc-900" : "bg-zinc-900 text-zinc-300"}`}
            >
              {t.label}
            </button>
          ))}
        </nav>
        {tab === "stock" ? <StockTab /> : null}
        {tab && tab !== "stock" && !data ? <p className="text-sm text-zinc-400">Chargement…</p> : null}
        {tab === "now" && data ? <NowTab data={data} /> : null}
        {tab === "visit" && data ? <VisitTab data={data} /> : null}
        {tab === "sales" && data ? <SalesTab data={data} /> : null}
      </div>
    </main>
  );
}
