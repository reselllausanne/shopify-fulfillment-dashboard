"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScanResult, ScanSize } from "@/lib/aubonne/opportunity";
import { aubonneVerdict, type AubonneVerdict, type VerdictCode } from "@/lib/aubonne/verdict";
import { ProfitPanel } from "../_components/ProfitPanel";
import { verdictAtTag, type AnyScan } from "@/lib/market/anyScanRules";

type Ok = Extract<ScanResult, { ok: true }>;

type Picked = {
  key: string;
  gtin: string;
  styleColor: string | null;
  name: string | null;
  sizeEu: string | null;
  tagChf: number;
  code: VerdictCode;
  profitChf: number | null;
  at: string;
};

const LIST_KEY = "aubonne-scanner-list-v1";
const TAGS_KEY = "aubonne-scanner-tags-v1";

const BANNER: Record<VerdictCode, string> = {
  ACHETER: "bg-emerald-600 text-white",
  POTENTIEL: "bg-amber-400 text-black",
  NON: "bg-red-600 text-white",
  PRIX: "bg-sky-700 text-white",
};

const CHIP: Record<VerdictCode, string> = {
  ACHETER: "bg-emerald-600/20 text-emerald-300 border-emerald-700",
  POTENTIEL: "bg-amber-500/20 text-amber-200 border-amber-700",
  NON: "bg-red-600/20 text-red-300 border-red-800",
  PRIX: "bg-zinc-800 text-zinc-300 border-zinc-700",
};

const LEVEL: Record<string, string> = {
  HIGH: "text-emerald-400",
  MEDIUM: "text-sky-400",
  LOW: "text-amber-400",
  OOS: "text-zinc-500",
};

const chf = (n: number | null | undefined) => (n == null ? "–" : `${Math.round(n)} CHF`);

function readJson<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function verdictAt(size: ScanSize, tag: number | null): AubonneVerdict {
  return tag == null ? size.verdict : aubonneVerdict({ resale: size.resale, demand: size.demand, tagPriceChf: tag });
}

export default function AubonneScannerPage() {
  const [code, setCode] = useState("");
  const [result, setResult] = useState<Ok | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [warm, setWarm] = useState<"loading" | "ready" | "error">("loading");
  const [camera, setCamera] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [tags, setTags] = useState<Record<string, number>>({});
  const [tagText, setTagText] = useState("");
  const [list, setList] = useState<Picked[]>([]);
  const [anyScan, setAnyScan] = useState<AnyScan | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const readerRef = useRef<{ reset: () => void } | null>(null);
  const lastCodeRef = useRef<{ code: string; at: number }>({ code: "", at: 0 });

  useEffect(() => {
    setTags(readJson(TAGS_KEY, {}));
    setList(readJson(LIST_KEY, []));
    fetch("/api/aubonne/scan?warm=1", { cache: "no-store" })
      .then((r) => setWarm(r.ok ? "ready" : "error"))
      .catch(() => setWarm("error"));
  }, []);

  useEffect(() => {
    window.localStorage.setItem(LIST_KEY, JSON.stringify(list));
  }, [list]);

  const lookup = useCallback(async (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/aubonne/scan?code=${encodeURIComponent(value)}`, { cache: "no-store" });
      const data = (await res.json()) as ScanResult;
      if (!data.ok) {
        setResult(null);
        setError(data.error);
        return;
      }
      setResult(data);
      setSelected(data.scanned?.gtin ?? null);
      const style = data.product.styleColor ?? "";
      const known = style ? readJson<Record<string, number>>(TAGS_KEY, {})[style] : undefined;
      setTagText(known != null ? String(known) : "");
      if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate?.(60);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erreur réseau");
    } finally {
      setBusy(false);
    }
  }, []);

  // Links from the Aubonne page open the scanner on one pair: /aubonne/scanner?code=<gtin>.
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("code");
    if (fromUrl) {
      setCode(fromUrl);
      void lookup(fromUrl);
    }
  }, [lookup]);

  // Camera: zxing reads EAN/UPC from the box label.
  useEffect(() => {
    if (!camera) return;
    let stopped = false;
    (async () => {
      try {
        const zx = await import("@zxing/library");
        const hints = new Map();
        hints.set(zx.DecodeHintType.POSSIBLE_FORMATS, [
          zx.BarcodeFormat.EAN_13,
          zx.BarcodeFormat.UPC_A,
          zx.BarcodeFormat.EAN_8,
          zx.BarcodeFormat.UPC_E,
          zx.BarcodeFormat.CODE_128,
        ]);
        hints.set(zx.DecodeHintType.TRY_HARDER, true);
        const reader = new zx.BrowserMultiFormatReader(hints, 250);
        readerRef.current = reader;
        if (stopped || !videoRef.current) return;
        await reader.decodeFromConstraints(
          { video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } },
          videoRef.current,
          (res) => {
            if (!res) return;
            const text = res.getText();
            const now = Date.now();
            if (text === lastCodeRef.current.code && now - lastCodeRef.current.at < 4000) return;
            lastCodeRef.current = { code: text, at: now };
            setCode(text);
            void lookup(text);
          }
        );
        setCameraError("");
      } catch (err) {
        setCameraError(
          err instanceof Error && /permission|denied|notallowed/i.test(err.message)
            ? "Caméra refusée : autorise la caméra pour ce site dans les réglages du navigateur."
            : `Caméra indisponible (${err instanceof Error ? err.message : "erreur"}). Tape le code à la main.`
        );
        setCamera(false);
      }
    })();
    return () => {
      stopped = true;
      readerRef.current?.reset();
      readerRef.current = null;
    };
  }, [camera, lookup]);

  const tag = useMemo(() => {
    const n = Number.parseFloat(tagText.replace(",", "."));
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [tagText]);

  const style = result?.product.styleColor ?? null;
  const setTag = (text: string) => {
    setTagText(text);
    const n = Number.parseFloat(text.replace(",", "."));
    if (!style) return;
    const next = { ...tags };
    if (Number.isFinite(n) && n > 0) next[style] = n;
    else delete next[style];
    setTags(next);
    window.localStorage.setItem(TAGS_KEY, JSON.stringify(next));
  };

  const size = result ? result.sizes.find((s) => s.gtin === selected) ?? result.scanned ?? null : null;
  // A pair StockX prices gets the pair verdict; anything else (Lego, electronics…) the market one.
  const hasStx = size?.stockxCostChf != null;
  const verdict = size ? verdictAt(size, tag) : null;
  const marketVerdict = anyScan && anyScan.gtin === size?.gtin ? verdictAtTag(anyScan.advice, tag) : null;
  const productName = result?.product.name ?? (anyScan?.gtin === size?.gtin ? anyScan?.name : null) ?? null;
  const productImage = result?.product.imageUrl ?? (anyScan?.gtin === size?.gtin ? anyScan?.imageUrl : null) ?? null;

  const add = () => {
    if (!result || !size || tag == null || !verdict) return;
    setList((prev) => [
      {
        key: `${size.gtin}-${Date.now()}`,
        gtin: size.gtin,
        styleColor: result.product.styleColor,
        name: productName,
        sizeEu: size.sizeEu,
        tagChf: tag,
        code: hasStx || !marketVerdict ? verdict.code : marketVerdict.code,
        profitChf: hasStx || !marketVerdict ? verdict.profitChf : marketVerdict.profitChf,
        at: new Date().toISOString(),
      },
      ...prev,
    ]);
  };

  const totals = useMemo(() => {
    const buy = list.filter((p) => p.code === "ACHETER" || p.code === "POTENTIEL");
    return {
      pairs: buy.length,
      cost: buy.reduce((s, p) => s + p.tagChf, 0),
      gain: buy.reduce((s, p) => s + (p.profitChf ?? 0), 0),
    };
  }, [list]);

  const copyList = async () => {
    const text = list
      .map((p) => `${p.code} · ${p.name ?? p.styleColor ?? p.gtin} · EU ${p.sizeEu ?? "?"} · ${p.tagChf} CHF · gain ${chf(p.profitChf)} · ${p.gtin}`)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard refused: nothing to do */
    }
  };

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100 px-3 py-4">
      <div className="max-w-xl mx-auto space-y-4">
        <header className="flex items-end justify-between gap-2">
          <div>
            <a href="/admin" className="text-sm text-zinc-400 hover:text-white">
              Admin
            </a>
            <h1 className="text-xl font-semibold">Scanner magasin</h1>
            <p className="text-xs text-zinc-400">
              N&apos;importe quel magasin : scanne la boîte, tape le prix de l&apos;étiquette.{" "}
              {warm === "loading" ? "Chargement de nos ventes…" : warm === "ready" ? "Nos ventes 180 j sont chargées." : "Ventes non chargées : le premier scan sera plus lent."}
            </p>
          </div>
          <a href="/aubonne/photo" className="ml-auto rounded-lg bg-sky-700 px-4 py-3 text-sm font-medium">
            Photo étiquettes
          </a>
          <button
            type="button"
            onClick={() => setCamera((c) => !c)}
            className={`rounded-lg px-4 py-3 text-sm font-medium ${camera ? "bg-zinc-700" : "bg-emerald-600"}`}
          >
            {camera ? "Arrêter la caméra" : "Caméra"}
          </button>
        </header>

        {camera ? (
          <div className="relative overflow-hidden rounded-lg border border-zinc-800 bg-black">
            <video ref={videoRef} className="w-full aspect-video object-cover" muted playsInline />
            <div className="pointer-events-none absolute inset-x-8 top-1/2 h-0.5 bg-red-500/80" />
          </div>
        ) : null}
        {cameraError ? <p className="text-sm text-amber-300">{cameraError}</p> : null}

        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void lookup(code);
          }}
        >
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Code-barres ou code style (JA1369-001)"
            className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-3 text-base"
            autoCapitalize="characters"
            autoCorrect="off"
          />
          <button type="submit" disabled={busy} className="rounded-lg bg-zinc-100 px-4 py-3 text-sm font-medium text-zinc-900 disabled:opacity-50">
            {busy ? "…" : "Voir"}
          </button>
        </form>
        {error ? <p className="text-sm text-red-400">{error}</p> : null}

        {result ? (
          <section className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900 p-3">
            <div className="flex gap-3">
              {productImage ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={productImage} alt="" className="h-20 w-20 rounded bg-white object-contain" />
              ) : (
                <div className="h-20 w-20 rounded bg-zinc-800" />
              )}
              <div className="min-w-0">
                <div className="font-medium leading-tight">{productName ?? "Article inconnu"}</div>
                <div className="text-xs text-zinc-400">
                  {[result.product.brand, result.product.styleColor, result.product.retailPrice ? `retail ${result.product.retailPrice}` : null].filter(Boolean).join(" · ")}
                </div>
                {size ? (
                  <div className="mt-1 text-sm">
                    EU {size.sizeEu ?? "?"}
                    {size.level ? (
                      <>
                        {" · "}
                        <span className={LEVEL[size.level] ?? "text-zinc-400"}>Aubonne {size.level}</span>
                      </>
                    ) : null}
                    {size.ownedUnits > 0 ? <span className="text-amber-300"> · déjà {size.ownedUnits} chez nous</span> : null}
                  </div>
                ) : (
                  <div className="mt-1 text-sm text-zinc-400">Choisis la taille ci-dessous.</div>
                )}
              </div>
            </div>

            <label className="block">
              <span className="text-xs text-zinc-400">Prix sur l&apos;étiquette (CHF, même prix pour toutes les tailles du modèle)</span>
              <input
                value={tagText}
                onChange={(e) => setTag(e.target.value)}
                inputMode="decimal"
                placeholder="ex. 119.95"
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-3 text-2xl font-semibold"
              />
            </label>

            {size && hasStx ? (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-zinc-800 bg-zinc-950/60 p-2 text-sm">
                <dt className="text-zinc-400">StockX, achat</dt>
                <dd className="text-right">
                  {chf(size.stockxCostChf)}
                  {size.stockxCostChf != null && !size.stockxLive ? <span className="text-amber-300"> (sans offre)</span> : null}
                </dd>
                <dt className="text-zinc-400">Galaxus, notre prix (HT)</dt>
                <dd className="text-right">{chf(size.resale.sellExVatChf)}</dd>
                <dt className="text-zinc-400">Galaxus, en ligne aujourd&apos;hui</dt>
                <dd className="text-right">{size.ours.galaxusChf != null ? `${chf(size.ours.galaxusChf)} · stock ${size.ours.galaxusStock ?? "?"}` : <span className="text-zinc-500">pas listée</span>}</dd>
                <dt className="text-zinc-400">Site, en ligne aujourd&apos;hui</dt>
                <dd className="text-right">{size.ours.shopifyChf != null ? `${chf(size.ours.shopifyChf)} · stock ${size.ours.shopifyStock ?? "?"}` : <span className="text-zinc-500">pas listée</span>}</dd>
                <dt className="text-zinc-400">Nous laisse avant l&apos;achat</dt>
                <dd className="text-right font-medium">{chf(size.resale.netRevenueChf)}</dd>
              </dl>
            ) : null}

            {size ? <ProfitPanel gtin={size.gtin} name={result.product.name} styleColor={result.product.styleColor} sizeEu={size.sizeEu} tagChf={tag} onScan={setAnyScan} /> : null}

            {size && verdict ? (
              <>
                {hasStx ? (
                  <>
                    <div className={`rounded-lg px-4 py-4 text-center ${BANNER[verdict.code]}`}>
                      <div className="text-2xl font-bold">{verdict.code === "PRIX" ? verdict.title : verdict.title.toUpperCase()}</div>
                      {verdict.code !== "PRIX" && verdict.profitChf != null ? (
                        <div className="text-sm opacity-90">
                          Gain {chf(verdict.profitChf)} · {verdict.margin != null ? `${Math.round(verdict.margin * 100)} %` : ""}
                        </div>
                      ) : null}
                      <div className="mt-1 text-xs opacity-90">
                        Achat max {chf(verdict.maxBuyChf)} · potentiel max {chf(verdict.maxPotentialChf)}
                      </div>
                    </div>
                    <ul className="space-y-1 text-sm text-zinc-300">
                      {verdict.reasons.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                      {size.stockxCostChf != null && !size.stockxLive ? <li className="text-amber-300">Prix StockX sans offre en ce moment : à prendre avec prudence.</li> : null}
                    </ul>
                  </>
                ) : null}
                {size.openOrders.length ? (
                  <div className="rounded border border-emerald-800 bg-emerald-950/40 p-2 text-sm">
                    {size.openOrders.map((o) => (
                      <div key={`${o.channel}-${o.ref}`}>
                        {o.channel === "GALAXUS" ? "Galaxus" : "Shopify"} {o.ref} · vendue {chf(o.priceChf)}
                        {o.deadline ? ` · livrer avant le ${new Date(o.deadline).toLocaleDateString("fr-CH")}` : ""} · {o.note}
                      </div>
                    ))}
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={add}
                  disabled={tag == null}
                  className="w-full rounded-lg bg-zinc-100 py-3 text-sm font-medium text-zinc-900 disabled:opacity-40"
                >
                  {tag == null ? "Entre le prix pour ajouter à ma liste" : `Ajouter à ma liste (EU ${size.sizeEu ?? "?"}, ${tag} CHF)`}
                </button>
              </>
            ) : null}

            <div>
              <div className="mb-1 text-xs text-zinc-400">Toutes les tailles de ce coloris</div>
              <div className="divide-y divide-zinc-800 rounded border border-zinc-800">
                {result.sizes.map((s) => {
                  const v = verdictAt(s, tag);
                  return (
                    <button
                      type="button"
                      key={s.gtin}
                      onClick={() => setSelected(s.gtin)}
                      className={`flex w-full items-center justify-between gap-2 px-2 py-2 text-left text-sm ${s.gtin === size?.gtin ? "bg-zinc-800" : ""}`}
                    >
                      <span className="w-14">EU {s.sizeEu ?? "?"}</span>
                      <span className={`w-16 text-xs ${LEVEL[s.level ?? ""] ?? "text-zinc-500"}`}>{s.level ?? "–"}</span>
                      <span className="w-20 text-xs text-zinc-400">StockX {chf(s.stockxCostChf)}</span>
                      <span className="w-20 text-xs text-zinc-400">max {chf(v.maxBuyChf ?? v.maxPotentialChf)}</span>
                      <span className={`rounded border px-1.5 py-0.5 text-[11px] ${CHIP[v.code]}`}>
                        {v.code === "PRIX" ? (v.maxBuyChf != null ? "achat" : "potentiel") : v.code.toLowerCase()}
                        {s.openOrders.length ? " · cmd" : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        ) : null}

        <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-medium">Ma liste ({list.length})</h2>
            <div className="flex gap-2 text-xs">
              <button type="button" onClick={copyList} className="rounded bg-zinc-800 px-2 py-1">
                Copier
              </button>
              <button
                type="button"
                onClick={() => {
                  if (window.confirm("Vider la liste ?")) setList([]);
                }}
                className="rounded bg-zinc-800 px-2 py-1"
              >
                Vider
              </button>
            </div>
          </div>
          <p className="mb-2 text-xs text-zinc-400">
            À acheter ou potentiel : {totals.pairs} paire{totals.pairs > 1 ? "s" : ""} · {chf(totals.cost)} · gain estimé {chf(totals.gain)}. Gardée sur ce téléphone.
          </p>
          <ul className="space-y-1 text-sm">
            {list.map((p) => (
              <li key={p.key} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  <span className={`mr-1 rounded border px-1 text-[11px] ${CHIP[p.code]}`}>{p.code.toLowerCase()}</span>
                  {p.name ?? p.styleColor} · EU {p.sizeEu ?? "?"} · {p.tagChf} CHF
                </span>
                <button type="button" onClick={() => setList((prev) => prev.filter((x) => x.key !== p.key))} className="text-xs text-zinc-500">
                  retirer
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
