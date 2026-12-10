"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { PriceObservationCreated, PriceObservationsAnswer } from "@/app/api/price-observations/route";
import { isValidGtin, normalizeGtin, normalizePrice, type PriceObservationView } from "@/lib/priceObservations/normalize";
import { useWarehouse } from "../_lib/context";
import { fmtMoney, fmtTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { CameraScanner } from "../_components/CameraScanner";
import { PriceHistory } from "../_components/PriceHistory";
import { FeedbackBanner, beep, cleanScan, type ScanFeedback } from "../_components/scan";
import { Btn, Card, EmptyState, ErrorNote, Field, Loading, PageHeader, Segmented, cx, inputCls } from "../_components/ui";

/** The last store typed on this phone: the next capture is most often in the same store. */
const STORE_KEY = "warehouse.priceStore.v1";
const JSON_HEADERS = { "content-type": "application/json" };

/** Enter in a field goes to the next one (a hand scanner ends its code with Enter): only the price saves. */
function nextOnEnter(e: KeyboardEvent<HTMLInputElement>, next: RefObject<HTMLInputElement | null>) {
  if (e.key !== "Enter") return;
  e.preventDefault();
  next.current?.focus();
}

/** Midnight on this device (the phone is in the shop's time zone): "today" for the list of captures. */
function startOfToday(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

async function loadToday(): Promise<PriceObservationView[]> {
  const q = new URLSearchParams({ sourceKind: "store_manual", since: startOfToday(), limit: "200" });
  const res = await fetch(`/api/price-observations?${q}`, { cache: "no-store" });
  const json = (await res.json().catch(() => null)) as PriceObservationsAnswer | null;
  if (!json?.ok) throw new Error(json && !json.ok ? json.error : `Liste indisponible (${res.status}).`);
  return json.observations;
}

/**
 * Relevé de prix magasin: in a physical store, scan a box with the phone (or type its barcode), type the price
 * and the store, save. Each capture is a price observation ("store_manual") that joins the price history of the
 * barcode, next to what Google Shopping and the shop pages showed.
 */
export default function PriceCapturePage() {
  const wh = useWarehouse();
  const [store, setStore] = useState("");
  const [gtin, setGtin] = useState("");
  const [price, setPrice] = useState("");
  const [currency, setCurrency] = useState<"CHF" | "EUR">("CHF");
  const [size, setSize] = useState("");
  const [note, setNote] = useState("");
  const [stock, setStock] = useState<"yes" | "no">("yes");
  const [camera, setCamera] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ScanFeedback | null>(null);
  const [lastGtin, setLastGtin] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const priceRef = useRef<HTMLInputElement>(null);
  const gtinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      setStore(window.localStorage.getItem(STORE_KEY) ?? "");
    } catch {
      /* private mode: nothing remembered */
    }
  }, []);

  const today = useLoad(loadToday, [refresh]);
  const stores = useMemo(() => [...new Set((today.data ?? []).map((o) => o.sourceName))].slice(0, 20), [today.data]);

  const code = normalizeGtin(gtin);
  const codeOk = Boolean(code && isValidGtin(code));
  const digits = gtin.replace(/\D/g, "").length;
  const codeHint = !gtin.trim() ? null : !code ? (digits >= 8 ? "8, 12, 13 ou 14 chiffres." : null) : !codeOk ? "Code-barres faux : un chiffre est mal lu ou mal tapé." : null;
  const amount = normalizePrice(price);
  const historyCode = codeOk ? code : lastGtin;

  const say = (tone: ScanFeedback["tone"], message: string) => setFeedback({ tone, message, at: Date.now() });

  const onCamera = (raw: string) => {
    setCamera(false);
    const read = cleanScan(raw);
    const g = normalizeGtin(read);
    if (!g || !isValidGtin(g)) {
      say("warn", `Code lu « ${read} » : ce n'est pas un code-barres d'article. Réessayer ou le taper.`);
      return;
    }
    if (!wh.muted) beep("ok");
    setGtin(g);
    setFeedback(null);
    window.setTimeout(() => priceRef.current?.focus(), 50);
  };

  const save = async () => {
    if (busy) return;
    const name = store.trim();
    if (!name) return say("warn", "Nom du magasin manquant.");
    if (!codeOk || !code) return say("warn", gtin.trim() ? "Code-barres faux : le vérifier." : "Scanner ou taper le code-barres.");
    if (amount === null) return say("warn", "Prix manquant ou illisible (ex. 129.90).");
    setBusy(true);
    try {
      const res = await fetch("/api/price-observations", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ sourceKind: "store_manual", gtin: code, price: amount, currency, sourceName: name, size: size || null, notes: note || null, inStock: stock === "yes", observedBy: wh.operator?.name ?? null }),
      });
      const json = (await res.json().catch(() => null)) as PriceObservationCreated | null;
      if (!json?.ok) return say("error", json && !json.ok ? json.error : `Échec (${res.status}) : rien n'a été enregistré.`);
      try {
        window.localStorage.setItem(STORE_KEY, name);
      } catch {
        /* not remembered, still saved */
      }
      say("ok", `${fmtMoney(json.observation.price, json.observation.currency ?? "")} noté chez ${json.observation.sourceName}.`);
      setLastGtin(code);
      setGtin("");
      setPrice("");
      setSize("");
      setNote("");
      setStock("yes");
      setRefresh((n) => n + 1);
    } catch {
      say("error", "Connexion perdue : rien n'a été enregistré.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (o: PriceObservationView) => {
    if (!window.confirm(`Supprimer le relevé ${fmtMoney(o.price, o.currency ?? "")} chez ${o.sourceName} ?`)) return;
    try {
      const res = await fetch(`/api/price-observations?id=${encodeURIComponent(o.id)}`, { method: "DELETE" });
      const json = (await res.json().catch(() => null)) as { ok: boolean; error?: string } | null;
      if (!json?.ok) say("error", json?.error ?? `Échec (${res.status}).`);
      else say("info", "Relevé supprimé.");
    } catch {
      say("error", "Connexion perdue : relevé non supprimé.");
    }
    setRefresh((n) => n + 1);
  };

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <PageHeader title="Relevé de prix magasin" subtitle="Scanner la boîte, noter le prix vu en magasin. Il rejoint l'historique des prix du code-barres." />

      <Card>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field label="Magasin">
            <input
              className={inputCls}
              value={store}
              onChange={(e) => setStore(e.target.value)}
              onKeyDown={(e) => nextOnEnter(e, gtinRef)}
              placeholder="Ochsner Sport Lausanne, Foot Locker Flon…"
              list="price-stores"
              autoComplete="off"
              enterKeyHint="next"
            />
            <datalist id="price-stores">
              {stores.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </Field>

          {camera ? <CameraScanner onCode={onCamera} onClose={() => setCamera(false)} /> : null}

          <Field label="Code-barres" hint={codeHint ? <span className="text-red-700 dark:text-red-300">{codeHint}</span> : undefined}>
            <div className="flex gap-2">
              <input
                ref={gtinRef}
                className={cx(inputCls, "min-w-0 flex-1 font-mono text-base")}
                value={gtin}
                onChange={(e) => setGtin(e.target.value)}
                onKeyDown={(e) => nextOnEnter(e, priceRef)}
                placeholder="0196153338011"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="next"
                aria-invalid={Boolean(codeHint)}
              />
              {!camera ? (
                <Btn onClick={() => setCamera(true)} title="Lire le code-barres avec la caméra du téléphone">
                  Caméra
                </Btn>
              ) : null}
            </div>
          </Field>

          <Field label="Prix">
            <div className="flex gap-2">
              <input ref={priceRef} className={cx(inputCls, "min-w-0 flex-1 text-lg font-semibold tabular-nums")} value={price} onChange={(e) => setPrice(e.target.value)} placeholder="129.90" inputMode="decimal" autoComplete="off" enterKeyHint="done" />
              <div className="shrink-0">
                <Segmented value={currency} onChange={setCurrency} options={[{ value: "CHF", label: "CHF" }, { value: "EUR", label: "EUR" }]} />
              </div>
            </div>
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Taille (facultatif)">
              <input className={inputCls} value={size} onChange={(e) => setSize(e.target.value)} placeholder="42.5" autoComplete="off" />
            </Field>
            {/* Not a <label>: a click on the caption must not press the first option. */}
            <div className="text-sm">
              <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">En rayon</span>
              <Segmented value={stock} onChange={setStock} options={[{ value: "yes", label: "En stock" }, { value: "no", label: "Épuisé" }]} />
            </div>
          </div>

          <Field label="Note (facultatif)">
            <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Promo, prix barré, dernière paire…" autoComplete="off" />
          </Field>

          <Btn type="submit" variant="primary" size="xl" className="w-full" busy={busy}>
            Enregistrer le prix
          </Btn>
          {feedback ? <FeedbackBanner feedback={feedback} /> : null}
        </form>
      </Card>

      {historyCode ? (
        <Card>
          <PriceHistory key={historyCode} gtin={historyCode} reloadKey={refresh} />
        </Card>
      ) : null}

      <Card title="Relevés du jour" subtitle={today.data ? `${today.data.length} prix noté${today.data.length > 1 ? "s" : ""} aujourd'hui` : undefined} flush>
        {today.error ? (
          <div className="p-4">
            <ErrorNote error={today.error} onRetry={() => void today.reload()} />
          </div>
        ) : today.loading && !today.data ? (
          <Loading />
        ) : !today.data?.length ? (
          <EmptyState title="Aucun prix noté aujourd'hui." />
        ) : (
          <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
            {today.data.map((o) => (
              <li key={o.id} className="flex items-start gap-3 px-4 py-3">
                <span className="w-12 shrink-0 pt-0.5 text-xs tabular-nums text-slate-500 dark:text-slate-400">{fmtTime(new Date(o.observedAt))}</span>
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setLastGtin(o.gtin)} title="Voir l'historique des prix de ce code-barres">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                    <span className="truncate font-medium text-slate-900 dark:text-slate-100">{o.sourceName}</span>
                    <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-100">{fmtMoney(o.price, o.currency ?? "")}</span>
                  </div>
                  <div className="truncate text-xs text-slate-500 dark:text-slate-400">
                    {[o.gtin ?? o.sku, o.size, o.inStock === false ? "épuisé" : null, o.observedBy, o.notes].filter(Boolean).join(" · ")}
                  </div>
                </button>
                <Btn size="sm" variant="ghost" onClick={() => void remove(o)} title="Supprimer ce relevé (erreur de saisie)">
                  Supprimer
                </Btn>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
