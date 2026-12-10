"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SearchHit, ShippingBoard, ShippingRow, ShippingScan, ShippingStep } from "@/lib/warehouse/shipping";
import { errorMessage, newOpKey, whGesture, whGet, whPost } from "../_lib/api";
import { fmtDateTime, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Modal, Notice, PageHeader, Tabs, Td, Th, Thumb, Toggle, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";
import type { PresentOutcome } from "@/app/lib/labelPresent";
import { markLabelled, shipRow } from "./ship";

const STEP: Record<ShippingStep, { tab: string; label: string; tone: Tone; help: string }> = {
  PICK: { tab: "À prendre en rayon", label: "En rayon", tone: "green", help: "Une paire étiquetée est sur les étagères : la prendre, la scanner, imprimer l'étiquette du colis." },
  ARRIVED: { tab: "Arrivés, à envoyer", label: "Arrivé", tone: "blue", help: "La paire achetée pour la commande est arrivée : scanner le colis reçu, imprimer l'étiquette, envoyer." },
  ON_THE_WAY: { tab: "En route", label: "En route", tone: "slate", help: "Achetée, pas encore arrivée." },
  TO_BUY: { tab: "À acheter", label: "À acheter", tone: "amber", help: "Rien d'acheté et rien en rayon." },
  SUPPLIER_CANCELLED: { tab: "Achat annulé", label: "Achat annulé", tone: "red", help: "L'achat est tombé : racheter, ou prévenir le client." },
  OTHER_STOCK: { tab: "Autre fournisseur ou stock", label: "Autre source", tone: "slate", help: "Pas d'achat StockX attendu : autre fournisseur, ou stock sans étiquette de paire (magasin, partenaire, saisie manuelle)." },
};
/** Steps shown here. A line with nothing bought, or whose purchase fell through, is the orders page's business. */
const ORDER: ShippingStep[] = ["PICK", "ARRIVED", "ON_THE_WAY", "OTHER_STOCK"];
const PAGE = 100;

const age = (days: number) => (days === 0 ? "aujourd'hui" : days === 1 ? "hier" : `il y a ${days} j`);
const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

/** The list as shown, for a spreadsheet (semicolons: the separator Excel expects here). */
export function csvOf(rows: ShippingRow[]): string {
  const head = ["Canal", "Commande", "Client", "Pays", "Article", "Taille", "Code-barres", "Unité", "Situation", "Suivi fournisseur", "Référence achat", "Prévu le", "Commandée il y a (jours)", "Bloquée", "Note"];
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = rows.map((r) =>
    [r.channelLabel, r.orderRef, r.customerName, r.countryCode, r.productName, r.sizeLabel, r.gtin, `${r.unitNo}/${r.unitCount}`, r.late ? "En retard" : STEP[r.step].label, r.tracking, r.supplierRef, r.eta ? day(r.eta) : "", r.ageDays, r.blocked, r.note]
      .map(esc)
      .join(";")
  );
  return "﻿" + [head.join(";"), ...lines].join("\n");
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

type HistoryUnit = {
  id: string;
  unitIndex: number;
  state: string;
  stateLabel: string;
  stateAt: string;
  stateSource: string;
  supplierName: string | null;
  supplierRef: string | null;
  tracking: string | null;
  outTracking: string | null;
  note: string | null;
  firstSeenAt: string;
  events: Array<{ id: string; at: string; kind: string; source: string; actor: string | null; toStateLabel: string | null; note: string | null }>;
};

const SOURCE: Record<string, string> = { CHANNEL: "canal", SCAN: "scan", OPERATOR: "opérateur", SYSTEM: "système" };

/** What names a line on the screen, whatever list it comes from. */
type LineHead = { channel: string; channelLabel: string; lineRef: string; orderRef: string; channelOrderId?: string | null; productName: string; sizeLabel: string | null };

/** Everything that happened to the units of one line, oldest first. */
function History({ row, units, onClose }: { row: LineHead; units: HistoryUnit[]; onClose: () => void }) {
  return (
    <Card
      className="mb-4"
      title={`Historique · ${row.orderRef} · ${row.productName}`}
      subtitle={[row.sizeLabel, row.channelLabel, row.channelOrderId && row.channelOrderId !== row.orderRef ? `n° ${row.channelOrderId}` : null].filter(Boolean).join(" · ")}
      actions={
        <Btn size="sm" onClick={onClose}>
          Fermer
        </Btn>
      }
    >
      {units.length === 0 ? (
        <EmptyState title="Cette ligne n'est pas encore dans le carnet." />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {units.map((u) => (
            <div key={u.id} className="text-sm">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className="font-semibold">Unité {u.unitIndex + 1}</span>
                <Chip tone={u.state === "CANCELLED" ? "red" : u.state === "CONFIRMED" || u.state === "DELIVERED" ? "green" : "slate"}>{u.stateLabel}</Chip>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {[u.supplierRef ? `achat ${u.supplierRef}` : null, u.tracking ? `suivi ${u.tracking}` : null, u.outTracking ? `colis client ${u.outTracking}` : null].filter(Boolean).join(" · ")}
                </span>
              </div>
              <ol className="space-y-1 border-l border-slate-200 pl-3 dark:border-slate-700">
                {u.events.map((e) => (
                  <li key={e.id} className="text-xs">
                    <span className="tabular-nums text-slate-500 dark:text-slate-400">{fmtDateTime(e.at)}</span>
                    <span className="mx-1.5 text-slate-400">·</span>
                    <span className="font-medium">{e.kind === "STATE" ? e.toStateLabel : e.kind === "FACT" ? "Fait" : "Note"}</span>
                    {e.note ? <span className="text-slate-600 dark:text-slate-300"> — {e.note}</span> : null}
                    <span className="ml-1.5 text-slate-400">({SOURCE[e.source] ?? e.source.toLowerCase()}{e.actor ? ` · ${e.actor}` : ""})</span>
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

/** The former screen of this channel, with the code that finds the row there: the way out when the gesture here fails. */
function oldScreenHref(r: ShippingRow): string | null {
  if (r.labelScreen !== "/scan") return r.labelScreen;
  const code = r.step === "PICK" || r.step === "OTHER_STOCK" ? r.gtin : (r.tracking ?? r.gtin);
  return code ? `/scan?code=${encodeURIComponent(code)}` : "/scan";
}

/** The pair can be put in a parcel now, or the person says it is here. */
const canShip = (r: ShippingRow) => r.step === "PICK" || r.step === "ARRIVED" || r.step === "OTHER_STOCK" || r.step === "ON_THE_WAY";

/** What the gesture does on this channel, in the words of the person who clicks. */
function shipPromise(r: ShippingRow): string {
  switch (r.channel) {
    case "SHOPIFY":
      return "Étiquette Poste créée et imprimée, expédition enregistrée sur Shopify, client prévenu par e-mail.";
    case "GALAXUS_DIRECT":
      return "Étiquette Poste créée et imprimée, avis d'expédition envoyé à Galaxus. Si un bon de livraison papier est exigé, il s'ouvre pour le mettre dans le colis.";
    case "GALAXUS_WAREHOUSE":
      return `Toute la ligne part en un colis${r.unitCount > 1 ? ` (${r.unitCount} unités)` : ""} : étiquette Poste créée et imprimée, avis d'expédition envoyé à Galaxus.`;
    case "DECATHLON":
      return "Expédition enregistrée sur Decathlon, étiquette Poste créée et imprimée, bon de livraison ouvert pour le mettre dans le colis.";
    default:
      return "Étiquette créée et expédition enregistrée sur le canal.";
  }
}

const PRINTED: Record<PresentOutcome["how"], string> = {
  cups: "Étiquette imprimée.",
  qz: "Étiquette imprimée sur la station.",
  browser: "Boîte d'impression ouverte.",
  preview: "Aperçu de l'étiquette ouvert.",
  none: "Étiquette non imprimée.",
};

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
      {r.blocked ? <div className="mt-1 text-xs font-semibold text-red-700 dark:text-red-400">{r.blocked}</div> : null}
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
  history: (r: ShippingRow) => void;
  /** Label plus the channel's shipping record, from here; the pair in hand, when known, leaves the stock with it. */
  ship: (r: ShippingRow, unitId: string | null) => void;
};

function Actions({ r, a }: { r: ShippingRow; a: RowActions }) {
  const unitId = a.scannedUnitId ?? r.pair?.unitId ?? null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {a.reservationsEnabled && r.pair?.allocationId ? (
        <Btn size="sm" onClick={() => a.release(r)} busy={a.busy === r.key}>
          Libérer la paire
        </Btn>
      ) : null}
      {a.reservationsEnabled && !r.pair?.allocationId && unitId && (r.step === "PICK" || (a.scannedUnitId && r.step !== "ARRIVED")) ? (
        <Btn size="sm" onClick={() => a.reserve(r, unitId)} busy={a.busy === r.key}>
          Réserver seulement
        </Btn>
      ) : null}
      {canShip(r) ? (
        <Btn size="sm" variant={r.step === "ON_THE_WAY" ? "secondary" : "primary"} onClick={() => a.ship(r, unitId)} busy={a.busy === r.key} title={shipPromise(r)}>
          {r.step === "ON_THE_WAY" ? "Le colis est là : étiquette + expédier" : "Étiquette + expédier"}
        </Btn>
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
                  <button type="button" className="font-semibold tabular-nums underline-offset-2 hover:underline" title="Historique de cette ligne" onClick={() => actions.history(r)}>
                    {r.orderRef}
                  </button>
                  <Chip tone="slate">{r.channelLabel}</Chip>
                  {r.express ? <Chip tone="blue">Express</Chip> : null}
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  {[r.channelOrderId && r.channelOrderId !== r.orderRef ? `n° ${r.channelOrderId}` : null, r.customerName, r.countryCode, age(r.ageDays)].filter(Boolean).join(" · ")}
                </div>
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
  // The list refreshes by itself every minute; a gesture refreshes it at once.
  const board = useLoad<ShippingBoard>(() => whGet("shipping/board"), [], { intervalMs: 60_000 });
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
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [history, setHistory] = useState<{ row: LineHead; units: HistoryUnit[] } | null>(null);
  const [rereading, setRereading] = useState(false);
  const [suggestions, setSuggestions] = useState<SearchHit[]>([]);
  // The row about to leave, waiting for the person's yes; the pair in hand leaves the stock with it unless unticked.
  const [leaving, setLeaving] = useState<{ row: ShippingRow; unitId: string | null } | null>(null);
  const [takePair, setTakePair] = useState(true);
  const [leavingBusy, setLeavingBusy] = useState(false);
  const d = board.data?.available ? board.data : null;

  // While a person types (not a scanner: a scanner ends with Enter at once), the book proposes what matches.
  useEffect(() => {
    const q = code.trim();
    if (q.length < 2) {
      setSuggestions([]);
      return;
    }
    const timer = window.setTimeout(() => {
      whGet<{ hits: SearchHit[] }>("shipping/search", { q })
        .then((r) => setSuggestions(r.hits))
        .catch(() => setSuggestions([]));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [code]);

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

  // The book is read again from every channel now, instead of waiting for the next pass.
  const reread = async () => {
    setRereading(true);
    setFailure(null);
    try {
      await whGet<ShippingBoard>("shipping/board", { fresh: "1" });
      await board.reload();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setRereading(false);
    }
  };

  const openHistory = async (r: LineHead, busyKey: string | null = null) => {
    setBusy(busyKey);
    setFailure(null);
    try {
      const res = await fetch(`/api/orderbook/history?channel=${encodeURIComponent(r.channel)}&lineRef=${encodeURIComponent(r.lineRef)}`, { cache: "no-store" });
      const json = (await res.json()) as { ok: boolean; error?: string; units?: HistoryUnit[] };
      if (!res.ok || !json.ok) throw new Error(json.error ?? "Historique indisponible.");
      setHistory({ row: r, units: json.units ?? [] });
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  // Label, channel record, book, stock: one yes. Each step that fails stops the next and says so.
  const shipNow = async () => {
    if (!leaving) return;
    const { row, unitId } = leaving;
    const reserve = Boolean(takePair && unitId && d?.reservationsEnabled && !row.pair?.allocationId);
    setLeavingBusy(true);
    setFailure(null);
    setDone(null);
    try {
      if (reserve) {
        try {
          await whGesture("shipping/reserve", { opKey: newOpKey("sh"), unitId, channel: row.channel, lineRef: row.lineRef });
        } catch (err) {
          setFailure(`Paire non réservée, rien d'autre n'a été fait : ${errorMessage(err)}`);
          return;
        }
      }
      const result = await shipRow(row);
      const head = `${row.orderRef} · ${row.productName}${row.sizeLabel ? ` ${row.sizeLabel}` : ""}`;
      if (!result.ok) {
        const old = oldScreenHref(row);
        setFailure(`${head} : ${result.message}${reserve ? " La paire reste réservée pour cette commande." : ""}${old && result.status !== "ALREADY_FULFILLED" ? ` Ancien écran : ${old}` : ""}`);
        if (result.alreadyDone) await markLabelled(row, result).catch(() => null);
        setLeaving(null);
        await board.reload();
        return;
      }
      const book = await markLabelled(row, result);
      const print = result.print ? `${PRINTED[result.print.how]}${result.print.note ? ` ${result.print.note}` : ""}` : "";
      setDone([`${head} : ${result.message}`, print, book.ok ? null : `Le carnet n'a pas noté le départ (${book.error}) : il le verra à la prochaine lecture du canal.`].filter(Boolean).join(" "));
      setLeaving(null);
      setScan(null);
      await board.reload();
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setLeavingBusy(false);
      input.current?.focus();
    }
  };

  const actions: RowActions = {
    reservationsEnabled: Boolean(d?.reservationsEnabled),
    busy,
    scannedUnitId: null,
    history: (r) => void openHistory(r, r.key),
    ship: (r, unitId) => {
      setTakePair(true);
      setLeaving({ row: r, unitId });
    },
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
        (!blockedOnly || r.blocked) &&
        (!q || [r.orderRef, r.channelOrderId, r.productName, r.sizeLabel, r.gtin, r.sku, r.customerName, r.tracking, r.supplierRef].some((v) => String(v ?? "").toLowerCase().includes(q)))
    );
  }, [d, channel, country, expressOnly, blockedOnly, search]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(ORDER.map((s) => [s, 0])) as Record<ShippingStep, number>;
    for (const r of filtered) c[r.step] += 1;
    return c;
  }, [filtered]);
  const current: ShippingStep = tab ?? ORDER.find((s) => counts[s] > 0) ?? "PICK";
  const rows = filtered.filter((r) => r.step === current);

  // A proposal taken: an open line is shown in the list, a closed one tells its story.
  const pick = (h: SearchHit) => {
    setSuggestions([]);
    setCode("");
    setScan(null);
    if (h.open) {
      setSearch(h.orderRef);
      setChannel("");
      setCountry("");
      setExpressOnly(false);
      setBlockedOnly(false);
      setTab(null);
      setShown(PAGE);
      setHistory(null);
    } else {
      void openHistory(h);
    }
    input.current?.focus();
  };

  return (
    <div>
      <PageHeader title="Expédition" subtitle="Tout ce qui doit partir : Shopify, Galaxus, Decathlon. Une ligne par paire." />

      <form
        className="relative mb-4"
        onSubmit={(e) => {
          e.preventDefault();
          setSuggestions([]);
          if (code.trim() && !scanning) void run(code.trim());
        }}
      >
        <input
          ref={input}
          autoFocus
          className={inputCls + " h-14 text-lg"}
          placeholder="Scanner une étiquette de paire, un colis ou un code-barres — ou chercher : commande, client, modèle, taille, SKU, achat"
          aria-label="Scanner pour expédier"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setSuggestions([])}
          autoComplete="off"
          spellCheck={false}
        />
        {suggestions.length > 0 && code.trim().length >= 2 ? (
          <ul
            role="listbox"
            aria-label="Propositions"
            className="absolute z-20 mt-1 max-h-[28rem] w-full overflow-auto rounded-lg border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-900"
          >
            {suggestions.slice(0, 12).map((h) => (
              <li key={`${h.channel}:${h.lineRef}`} role="option" aria-selected={false}>
                <button type="button" className="flex w-full items-start justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-800" onClick={() => pick(h)}>
                  <span className="min-w-0">
                    <span className="font-semibold tabular-nums">{h.orderRef}</span>
                    {h.channelOrderId && h.channelOrderId !== h.orderRef ? <span className="text-xs text-slate-400"> · n° {h.channelOrderId}</span> : null}
                    <span className="text-slate-500 dark:text-slate-400"> · {h.channelLabel}</span>
                    <span className="block truncate text-slate-700 dark:text-slate-300">{[h.productName, h.sizeLabel, h.sku, h.customerName].filter(Boolean).join(" · ")}</span>
                  </span>
                  <span className="shrink-0 pt-0.5">{h.open ? <Chip tone="green">{h.open > 1 ? `${h.open} à expédier` : "à expédier"}</Chip> : <Chip tone="slate">{h.units[0]?.stateLabel ?? "partie"}</Chip>}</span>
                </button>
              </li>
            ))}
            {suggestions.length > 12 ? <li className="px-3 py-1.5 text-xs text-slate-500">… et {suggestions.length - 12} autres : préciser la recherche.</li> : null}
          </ul>
        ) : null}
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
      {history ? <History row={history.row} units={history.units} onClose={() => setHistory(null)} /> : null}
      {leaving ? (
        <Modal
          open
          title="Étiquette + expédier"
          onClose={() => (leavingBusy ? null : setLeaving(null))}
          footer={
            <>
              {oldScreenHref(leaving.row) ? (
                <Link className="mr-auto self-center text-xs text-slate-500 underline" href={oldScreenHref(leaving.row)!}>
                  Ancien écran →
                </Link>
              ) : null}
              <Btn onClick={() => setLeaving(null)} disabled={leavingBusy}>
                Annuler
              </Btn>
              <Btn variant="primary" onClick={() => void shipNow()} busy={leavingBusy}>
                Confirmer : étiquette + expédier
              </Btn>
            </>
          }
        >
          <div className="space-y-3 text-sm">
            <div className="flex items-start gap-3">
              <Thumb src={leaving.row.imageUrl} size={56} />
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">{leaving.row.productName}</div>
                <div className="text-slate-500 dark:text-slate-400">{[leaving.row.sizeLabel, leaving.row.gtin, leaving.row.sku].filter(Boolean).join(" · ")}</div>
                <div className="mt-1">
                  <span className="font-semibold tabular-nums">{leaving.row.orderRef}</span> · {leaving.row.channelLabel}
                  {leaving.row.customerName ? ` · ${leaving.row.customerName}` : ""}
                  {leaving.row.countryCode ? ` · ${leaving.row.countryCode}` : ""}
                  {leaving.row.unitCount > 1 && leaving.row.channel !== "GALAXUS_WAREHOUSE" ? ` · unité ${leaving.row.unitNo} sur ${leaving.row.unitCount}` : ""}
                </div>
              </div>
            </div>
            <p className="text-slate-700 dark:text-slate-300">{shipPromise(leaving.row)}</p>
            {leaving.row.step === "ON_THE_WAY" ? (
              <Notice tone="amber">Le carnet attend encore ce colis du fournisseur : confirmer seulement si la paire est bien là.</Notice>
            ) : null}
            {leaving.unitId && d?.reservationsEnabled && !leaving.row.pair?.allocationId ? (
              <Toggle checked={takePair} onChange={setTakePair} label={`La paire ${leaving.row.pair?.shortRef ?? "scannée"} sort du stock avec ce colis`} />
            ) : leaving.row.pair?.allocationId ? (
              <p className="text-xs text-slate-500">La paire {leaving.row.pair.shortRef} est réservée pour cette commande : elle sortira du stock au départ.</p>
            ) : null}
          </div>
        </Modal>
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
            <Toggle checked={blockedOnly} onChange={setBlockedOnly} label={`Bloquées seulement (${d.blocked})`} />
            <Btn size="sm" onClick={() => download(`expedition-${new Date().toISOString().slice(0, 10)}.csv`, csvOf(filtered))} disabled={filtered.length === 0}>
              Télécharger la liste (CSV)
            </Btn>
            <span className="ml-auto flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              Carnet lu le {fmtDateTime(d.at)} · 60 derniers jours
              <Btn size="sm" onClick={() => void reread()} busy={rereading} title="Relire Shopify, Galaxus et Decathlon maintenant">
                Relire les canaux
              </Btn>
            </span>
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
                <EmptyState title={search.trim() || channel || country || expressOnly || blockedOnly ? "Rien ici avec ces filtres." : "Rien dans cette situation."} />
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
