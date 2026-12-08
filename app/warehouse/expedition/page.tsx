"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ShippingBoard, ShippingRow, ShippingScan, ShippingStep } from "@/lib/warehouse/shipping";
import { errorMessage, newOpKey, whGesture, whGet, whPost } from "../_lib/api";
import { fmtDateTime, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, Tabs, Td, Th, Thumb, Toggle, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

const STEP: Record<ShippingStep, { tab: string; label: string; tone: Tone; help: string }> = {
  PICK: { tab: "À prendre en rayon", label: "En rayon", tone: "green", help: "Une paire étiquetée est sur les étagères : la prendre, la scanner, imprimer l'étiquette du colis." },
  ARRIVED: { tab: "Arrivés, à envoyer", label: "Arrivé", tone: "blue", help: "La paire achetée pour la commande est arrivée : scanner le colis reçu, imprimer l'étiquette, envoyer." },
  ON_THE_WAY: { tab: "En route", label: "En route", tone: "slate", help: "Achetée, pas encore arrivée." },
  TO_BUY: { tab: "À acheter", label: "À acheter", tone: "amber", help: "Rien d'acheté et rien en rayon." },
  SUPPLIER_CANCELLED: { tab: "Achat annulé", label: "Achat annulé", tone: "red", help: "L'achat est tombé : racheter, ou prévenir le client." },
  OTHER_STOCK: { tab: "Autre fournisseur ou stock", label: "Autre source", tone: "slate", help: "Pas d'achat StockX attendu : autre fournisseur, ou stock sans étiquette de paire (magasin, partenaire, saisie manuelle)." },
};
const ORDER: ShippingStep[] = ["PICK", "ARRIVED", "SUPPLIER_CANCELLED", "TO_BUY", "ON_THE_WAY", "OTHER_STOCK"];
const PAGE = 100;

const age = (days: number) => (days === 0 ? "aujourd'hui" : days === 1 ? "hier" : `il y a ${days} j`);
const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

/** Where the parcel label of a row is made, with the code that finds it there. */
function labelHref(r: ShippingRow): string | null {
  if (r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED") return null;
  if (r.labelScreen !== "/scan") return r.labelScreen;
  const code = r.step === "PICK" || r.step === "OTHER_STOCK" ? r.gtin : (r.tracking ?? r.gtin);
  return code ? `/scan?code=${encodeURIComponent(code)}` : null;
}

function Where({ r }: { r: ShippingRow }) {
  return (
    <div>
      <Chip tone={r.late ? "red" : STEP[r.step].tone} title={STEP[r.step].help}>
        {r.late ? "En retard" : STEP[r.step].label}
      </Chip>
      {r.pair ? (
        <div className="mt-1">
          <span className="font-mono text-base font-bold text-slate-900 dark:text-slate-100">{r.pair.locationShortCode ?? r.pair.locationCode ?? "Sans emplacement"}</span>
          <span className="ml-2 text-xs text-slate-500 dark:text-slate-400">
            paire {r.pair.shortRef}
            {r.pair.ownerName ? ` · de ${r.pair.ownerName}` : ""}
            {r.pair.allocationId ? " · réservée" : ""}
          </span>
        </div>
      ) : null}
      {!r.pair && (r.tracking || r.supplierRef) ? (
        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {r.tracking ? <span className="font-mono">{r.tracking}</span> : <span>Pas encore de suivi · {r.supplierRef}</span>}
          {r.eta ? <span> · prévu le {day(r.eta)}</span> : null}
        </div>
      ) : null}
      {r.note ? <div className="mt-1 text-xs font-semibold text-amber-700 dark:text-amber-400">{r.note}</div> : null}
    </div>
  );
}

type RowActions = {
  reservationsEnabled: boolean;
  busy: string | null;
  scannedUnitId: string | null;
  reserve: (r: ShippingRow, unitId: string) => void;
  release: (r: ShippingRow) => void;
};

function Actions({ r, a }: { r: ShippingRow; a: RowActions }) {
  const href = labelHref(r);
  const unitId = a.scannedUnitId ?? r.pair?.unitId ?? null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {a.reservationsEnabled && r.pair?.allocationId ? (
        <Btn size="sm" onClick={() => a.release(r)} busy={a.busy === r.key}>
          Libérer la paire
        </Btn>
      ) : null}
      {a.reservationsEnabled && !r.pair?.allocationId && unitId && (r.step === "PICK" || (a.scannedUnitId && r.step !== "ARRIVED")) ? (
        <Btn size="sm" variant={a.scannedUnitId ? "primary" : "secondary"} onClick={() => a.reserve(r, unitId)} busy={a.busy === r.key}>
          {a.scannedUnitId ? "Cette paire part pour cette commande" : "Réserver"}
        </Btn>
      ) : null}
      {href ? (
        <Link className="whitespace-nowrap text-sm font-semibold underline" href={href}>
          {r.labelScreen === "/scan" ? "Étiquette colis →" : "Préparer l'envoi →"}
        </Link>
      ) : r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED" ? (
        <Link className="whitespace-nowrap text-sm font-semibold underline" href="/ops/a-traiter">
          Voir à traiter →
        </Link>
      ) : null}
    </div>
  );
}

function Rows({ rows, actions }: { rows: ShippingRow[]; actions: RowActions }) {
  return (
    <div className="overflow-x-auto">
      <table className={tableCls}>
        <thead className={theadCls}>
          <tr>
            <Th />
            <Th>Article</Th>
            <Th>Commande</Th>
            <Th>Où est la paire</Th>
            <Th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={rowCls + " align-top hover:bg-slate-50/70 dark:hover:bg-slate-800/40"}>
              <Td className="w-14">
                <Thumb src={r.imageUrl} size={44} />
              </Td>
              <Td>
                <div className="font-medium text-slate-900 dark:text-slate-100">{r.productName}</div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  {[r.sizeLabel, r.gtin ?? "sans code-barres", r.sku].filter(Boolean).join(" · ")}
                  {r.unitCount > 1 ? ` · ${r.unitNo} sur ${r.unitCount}` : ""}
                </div>
              </Td>
              <Td>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold tabular-nums">{r.orderRef}</span>
                  <Chip tone="slate">{r.channelLabel}</Chip>
                  {r.express ? <Chip tone="blue">Express</Chip> : null}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">{[r.customerName, r.countryCode, age(r.ageDays)].filter(Boolean).join(" · ")}</div>
              </Td>
              <Td>
                <Where r={r} />
              </Td>
              <Td className="text-right">
                <Actions r={r} a={actions} />
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Everything that has to leave, from every channel, with where each pair is. One field for every scan. */
export default function ShippingPage() {
  const fresh = useRef(false);
  const board = useLoad<ShippingBoard>(() => {
    const query = fresh.current ? { fresh: "1" } : undefined;
    fresh.current = false;
    return whGet("shipping/board", query);
  }, []);
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [scan, setScan] = useState<ShippingScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<ShippingStep | null>(null);
  const [channel, setChannel] = useState("");
  const [country, setCountry] = useState("");
  const [expressOnly, setExpressOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const d = board.data?.available ? board.data : null;

  // A reserved pair leaves the stock once its channel says the parcel left: asked while this screen is open.
  const linked = Boolean(d?.reservationsEnabled);
  const reload = useRef(board.reload);
  reload.current = board.reload;
  useEffect(() => {
    if (!linked) return;
    const sync = () =>
      void whPost<{ lastSync: { shipped: number } | null }>("sales/sync", {})
        .then((r) => (r.lastSync?.shipped ? reload.current() : undefined))
        .catch(() => undefined);
    sync();
    const timer = window.setInterval(sync, 60_000);
    return () => window.clearInterval(timer);
  }, [linked]);

  const run = async (value: string) => {
    setScanning(true);
    setFailure(null);
    setDone(null);
    try {
      setScan(await whGet<ShippingScan>("shipping/scan", { code: value }));
    } catch (err) {
      setScan(null);
      setFailure(errorMessage(err));
    } finally {
      setScanning(false);
      setCode("");
      input.current?.focus();
    }
  };

  const gesture = async (key: string, success: string, call: () => Promise<unknown>) => {
    setBusy(key);
    setFailure(null);
    setDone(null);
    try {
      await call();
      setDone(success);
      setScan(null);
      await board.reload();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(null);
      input.current?.focus();
    }
  };

  const actions: RowActions = {
    reservationsEnabled: Boolean(d?.reservationsEnabled),
    busy,
    scannedUnitId: null,
    reserve: (r, unitId) =>
      void gesture(r.key, `Paire réservée pour la commande ${r.orderRef}. Elle sortira du stock dès que le colis sera enregistré expédié.`, () =>
        whGesture("shipping/reserve", { opKey: newOpKey("sh"), unitId, channel: r.channel, lineRef: r.lineRef })
      ),
    release: (r) =>
      void gesture(r.key, `Réservation retirée : la paire reste en rayon (commande ${r.orderRef}).`, () =>
        whGesture(`sales/allocations/${r.pair!.allocationId}/release`, { opKey: newOpKey("al"), reason: "Libérée depuis l'expédition" })
      ),
  };

  const filtered = useMemo(() => {
    if (!d) return [];
    const q = search.trim().toLowerCase();
    return d.rows.filter(
      (r) =>
        (!channel || r.channel === channel) &&
        (!country || r.countryCode?.toUpperCase() === country) &&
        (!expressOnly || r.express) &&
        (!q || [r.orderRef, r.productName, r.sizeLabel, r.gtin, r.sku, r.customerName, r.tracking].some((v) => String(v ?? "").toLowerCase().includes(q)))
    );
  }, [d, channel, country, expressOnly, search]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(ORDER.map((s) => [s, 0])) as Record<ShippingStep, number>;
    for (const r of filtered) c[r.step] += 1;
    return c;
  }, [filtered]);
  const current: ShippingStep = tab ?? ORDER.find((s) => counts[s] > 0) ?? "PICK";
  const rows = filtered.filter((r) => r.step === current);

  return (
    <div>
      <PageHeader
        title="Expédition"
        subtitle="Tout ce qui doit partir : Shopify, Galaxus, Decathlon. Une ligne par paire."
        actions={
          <Btn
            onClick={() => {
              fresh.current = true;
              void board.reload();
            }}
            busy={board.loading && Boolean(board.data)}
          >
            Relire les commandes
          </Btn>
        }
      />

      <form
        className="mb-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (code.trim() && !scanning) void run(code.trim());
        }}
      >
        <input
          ref={input}
          autoFocus
          className={inputCls + " h-14 text-lg"}
          placeholder="Scanner une étiquette de paire, un colis reçu ou un code-barres — ou taper un numéro de commande"
          aria-label="Scanner pour expédier"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </form>

      {scanning ? <Loading label="Recherche…" /> : null}
      {failure ? (
        <Notice tone="red" className="mb-4">
          {failure}
        </Notice>
      ) : null}
      {done ? (
        <Notice tone="green" className="mb-4">
          {done}
        </Notice>
      ) : null}
      {scan ? (
        <Card
          flush
          className="mb-4"
          title={scan.message}
          subtitle={scan.pair ? `${scan.pair.name}${scan.pair.sizeLabel ? ` · ${scan.pair.sizeLabel}` : ""} · paire ${scan.pair.shortRef}${scan.pair.locationCode ? ` · ${scan.pair.locationCode}` : ""}` : undefined}
          actions={
            <Btn size="sm" onClick={() => setScan(null)}>
              Fermer
            </Btn>
          }
        >
          {scan.rows.length ? (
            <Rows rows={scan.rows.slice(0, 20)} actions={{ ...actions, scannedUnitId: scan.pair && !scan.pair.blockers.length ? scan.pair.unitId : null }} />
          ) : null}
        </Card>
      ) : null}

      {!board.data ? (
        board.error ? (
          <ErrorNote error={board.error} onRetry={() => void board.reload()} />
        ) : (
          <Loading label="Lecture des commandes de tous les canaux…" />
        )
      ) : !board.data.available ? (
        <Notice tone="amber">{board.data.reason}</Notice>
      ) : d ? (
        <>
          {d.warnings.map((w) => (
            <Notice key={w} tone="red" className="mb-3">
              {w}
            </Notice>
          ))}
          {!d.reservationsEnabled ? (
            <Notice tone="amber" className="mb-3">
              Consultation seule sur cette installation : les paires en rayon sont indiquées, mais ne peuvent pas être réservées.
            </Notice>
          ) : null}

          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="w-52">
              <select className={inputCls} aria-label="Canal" value={channel} onChange={(e) => setChannel(e.target.value)}>
                <option value="">Tous les canaux ({d.rows.length})</option>
                {d.channels.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.label} ({c.count})
                  </option>
                ))}
              </select>
            </div>
            {d.countries.length > 1 ? (
              <div className="w-40">
                <select className={inputCls} aria-label="Pays" value={country} onChange={(e) => setCountry(e.target.value)}>
                  <option value="">Tous les pays</option>
                  {d.countries.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            <div className="w-72">
              <input
                className={inputCls}
                placeholder="Commande, modèle, client, suivi"
                aria-label="Chercher dans la liste"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setShown(PAGE);
                }}
              />
            </div>
            <Toggle checked={expressOnly} onChange={setExpressOnly} label="Express seulement" />
            <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">Commandes lues le {fmtDateTime(d.at)} · 60 derniers jours</span>
          </div>

          <Card flush title={STEP[current].tab} subtitle={STEP[current].help}>
            <div className="px-4 pt-2">
              <Tabs<ShippingStep>
                tabs={ORDER.map((s) => ({ id: s, label: STEP[s].tab, count: counts[s], tone: STEP[s].tone }))}
                value={current}
                onChange={(id) => {
                  setTab(id);
                  setShown(PAGE);
                }}
              />
            </div>
            {rows.length === 0 ? (
              <div className="p-4">
                <EmptyState title={search.trim() || channel || country || expressOnly ? "Rien ici avec ces filtres." : "Rien dans cette situation."} />
              </div>
            ) : (
              <Rows rows={rows.slice(0, shown)} actions={actions} />
            )}
            {rows.length > shown ? (
              <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <span>
                  {shown} lignes affichées sur {rows.length}.
                </span>
                <Btn onClick={() => setShown((v) => v + PAGE)}>Afficher la suite</Btn>
              </div>
            ) : null}
          </Card>
        </>
      ) : null}
    </div>
  );
}
