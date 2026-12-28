"use client";

import { useEffect, useState } from "react";
import type { TodoIssueKind, TodoResult, TodoUnit } from "@/lib/orderbook/todo";
import { entriesOf, sectionOf, type TodoSection } from "@/lib/orderbook/todoEntries";
import type { WhereToBuyResult } from "@/app/api/orderbook/where-to-buy/route";
import { fmtAge, fmtDateTime } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { PriceHistory } from "../_components/PriceHistory";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Modal, Notice, Tabs, Thumb, Toggle, inputCls } from "../_components/ui";
import { BestSourceDrawer, BestSourceWord, useBestSources } from "./BestSource";

/**
 * What a person has to do today about the orders: the pairs nobody has bought and why the automatic buyer
 * stopped, the purchases that fell through, the parcels without a number, the late deliveries. Each row
 * offers the gestures: let the buyer try again, hold it, accept a price, see where else to buy, enter a
 * purchase made elsewhere, look for the parcel number in the order mailbox.
 */

const KIND: Record<TodoIssueKind, { label: string; tone: "red" | "amber" | "slate" }> = {
  TO_BUY: { label: "À acheter", tone: "amber" },
  SUPPLIER_CANCELLED: { label: "Achat annulé", tone: "red" },
  NO_TRACKING: { label: "Sans suivi", tone: "amber" },
  LATE: { label: "En retard", tone: "red" },
  ARRIVED_UNSCANNED: { label: "Livrée, jamais scannée", tone: "amber" },
  OLD: { label: "Trop ancienne", tone: "slate" },
};
const ORDER: TodoIssueKind[] = ["SUPPLIER_CANCELLED", "TO_BUY", "LATE", "ARRIVED_UNSCANNED", "NO_TRACKING", "OLD"];
const chf = (v: number | null) => (v == null ? "—" : `${Math.round(v)} CHF`);

/** Delivery to Switzerland / France of a shop offer, and how we know (its page, its Shopify settings, Google). */
function DeliveryChip({ d }: { d?: { CH: boolean | null; FR: boolean | null; source: string } | null }) {
  const how = d?.source === "google" ? "Google la montre aux acheteurs de ce pays" : d?.source === "shopify" ? "liste des pays de la boutique (Shopify)" : "fiche produit de la boutique";
  if (!d) return <Chip tone="amber" title="La boutique ne dit pas où elle livre : vérifier avant d'acheter">livraison CH/FR à vérifier</Chip>;
  if (d.CH) return <Chip tone="green" title={how}>livre en Suisse</Chip>;
  if (d.FR) return <Chip tone="blue" title={how}>livre en France</Chip>;
  return <Chip tone="slate" title={how}>ne livre ni CH ni FR</Chip>;
}
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" }) : null);
const JSON_HEADERS = { "content-type": "application/json" };

type Answer = { ok: boolean; message?: string; error?: string };
async function post<T extends Answer>(url: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });
  const json = ((await res.json().catch(() => ({}))) ?? {}) as T;
  if (!res.ok && !json.error && !json.message) json.error = `Échec (${res.status}).`;
  return json;
}

/** The counts of one part of the to-do, the way the server counts the whole. */
function countsOf(units: TodoUnit[]): TodoResult["counts"] {
  const c = { TO_BUY: 0, SUPPLIER_CANCELLED: 0, NO_TRACKING: 0, LATE: 0, ARRIVED_UNSCANNED: 0, OLD: 0, total: units.length, express: 0, restock: 0 };
  for (const u of units) {
    c[u.issue.kind] += 1;
    if (u.express) c.express += 1;
    if (u.oversold) c.restock += 1;
  }
  return c;
}

type Supply = { supplierName: string; supplierRef: string; tracking: string; eta: string; note: string; hold: boolean };
const emptySupply = (u: TodoUnit, seller = ""): Supply => ({ supplierName: seller, supplierRef: "", tracking: "", eta: "", note: "", hold: Boolean(u.task) });

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300">{label}</span>
      {children}
    </label>
  );
}

function BuyerWord({ u }: { u: TodoUnit }) {
  const t = u.task;
  if (u.excludedWord && (u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED"))
    return (
      <div className="text-xs font-semibold text-amber-800 dark:text-amber-300">
        Jamais acheté automatiquement : « {u.excludedWord} » est une marque exclue. À acheter à la main.
      </div>
    );
  if (!t) return <div className="text-xs text-slate-500 dark:text-slate-400">L'acheteur automatique n'a rien à dire sur cette paire.</div>;
  return (
    <div className="text-xs text-slate-600 dark:text-slate-300">
      <span className="font-semibold">Acheteur : {t.reason}</span>
      {t.explanation ? <span> — {t.explanation}</span> : null}
      <div className="mt-0.5 text-slate-500 dark:text-slate-400">
        {[t.sellChf != null ? `vente ${chf(t.sellChf)}` : null, t.bestBuyChf != null ? `meilleur achat StockX ${chf(t.bestBuyChf)}${t.bestLane ? ` (${t.bestLane.toLowerCase()})` : ""}` : null, t.gapPct != null ? `écart ${t.gapPct > 0 ? "+" : ""}${Math.round(t.gapPct)} %` : null, t.lastVerdictAt ? `vu ${fmtAge(t.lastVerdictAt)}` : null]
          .filter(Boolean)
          .join(" · ")}
      </div>
      {t.suggestedAction ? <div className="mt-0.5 italic text-slate-500 dark:text-slate-400">{t.suggestedAction}</div> : null}
      <BuyerLog u={u} />
    </div>
  );
}

/** Where else the pair was seen (a shop, GOAT), from the stored searches: one tag with its link. Greyed above the sale + 10 %. */
function ElsewhereChip({ tag }: { tag: TodoUnit["elsewhere"] }) {
  if (!tag) return null;
  return (
    <a href={tag.url} target="_blank" rel="noopener noreferrer" className="inline-flex self-center" onClick={(e) => e.stopPropagation()}>
      <Chip tone={tag.fits === false ? "slate" : "green"} title={tag.title}>
        {tag.label} →
      </Chip>
    </a>
  );
}

/** Every pass of the automatic buyer over the line, newest first, folded under one line. */
function BuyerLog({ u }: { u: TodoUnit }) {
  const log = u.task?.history ?? [];
  if (log.length === 0) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer select-none text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100">
        Journal de l'acheteur ({log.length})
      </summary>
      <ol className="mt-1 space-y-0.5 border-l-2 border-slate-200 pl-2 dark:border-slate-700">
        {log.map((h, i) => (
          <li key={`${h.at}-${i}`} className="tabular-nums text-slate-600 dark:text-slate-300">
            <span className="text-slate-400">{fmtDateTime(h.at)}</span> · <span className="font-semibold">{h.status}</span>
            {h.reason ? ` · ${h.reason}` : ""}
            {h.cheapestChf != null ? ` · moins cher ${chf(h.cheapestChf)}${h.lane ? ` (${h.lane.toLowerCase()})` : ""}` : ""}
            {h.pageTotalChf != null ? ` · total panier ${chf(h.pageTotalChf)}` : ""}
            {h.detail ? <span className="text-slate-500 dark:text-slate-400"> — {h.detail}</span> : null}
          </li>
        ))}
      </ol>
    </details>
  );
}

const STOCKX_WORD: Record<NonNullable<TodoUnit["stockx"]>["word"], { label: string; tone: "green" | "blue" | "red" | "amber" | "slate" }> = {
  DELIVERED: { label: "StockX : livrée", tone: "green" },
  SHIPPED: { label: "StockX : expédiée", tone: "blue" },
  CANCELLED: { label: "StockX : annulée", tone: "red" },
  PENDING: { label: "StockX : pas encore expédiée", tone: "amber" },
  UNKNOWN: { label: "StockX : statut inconnu", tone: "slate" },
};

function SupplierWord({ u }: { u: TodoUnit }) {
  const s = u.supplier;
  const x = u.stockx;
  if (!s.name && !s.ref && !s.tracking && !x) return null;
  return (
    <div className="text-xs text-slate-600 dark:text-slate-300">
      {[s.name, s.ref ? `achat ${s.ref}` : null, s.tracking ? `colis ${s.tracking}` : "sans numéro de colis", s.eta ? `prévu le ${day(s.eta)}` : null, s.purchasedAt ? `acheté le ${day(s.purchasedAt)}` : null].filter(Boolean).join(" · ")}
      {s.source === "OPERATOR" ? <Chip tone="blue" className="ml-1.5">saisi à la main</Chip> : s.source === "MAIL" ? <Chip tone="blue" className="ml-1.5">trouvé dans les mails</Chip> : null}
      {x ? (
        <div className="mt-0.5">
          <Chip tone={STOCKX_WORD[x.word].tone} title={x.status ? `Statut du compte StockX : ${x.status}` : undefined}>
            {STOCKX_WORD[x.word].label}
          </Chip>
          <span className="ml-1.5 text-slate-500 dark:text-slate-400">{[x.orderNumber !== s.ref ? x.orderNumber : null, x.awb && x.awb !== s.tracking ? `colis ${x.awb}` : null].filter(Boolean).join(" · ")}</span>
        </div>
      ) : null}
    </div>
  );
}

/** The StockX order number of the unit's purchase, to correct when the automatic matching got it wrong. */
function Relink({ u, busy, onSubmit }: { u: TodoUnit; busy: boolean; onSubmit: (number: string) => void }) {
  const current = u.supplier.name === "STOCKX" ? (u.supplier.ref ?? "") : "";
  const [value, setValue] = useState(current);
  useEffect(() => setValue(current), [current]);
  const typed = value.trim().toUpperCase();
  const same = typed === current.toUpperCase();
  const ready = /^\d{2}-[A-Z0-9]{4,20}$/.test(typed);
  return (
    <form
      className="flex items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSubmit(typed);
      }}
    >
      <input
        aria-label="Numéro d'achat StockX"
        placeholder="N° StockX"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="h-7 w-36 rounded-md border border-slate-200 bg-transparent px-2 text-xs tabular-nums text-slate-700 placeholder:text-slate-400 focus:border-[#02C73A] focus:outline-none dark:border-slate-700 dark:text-slate-200"
      />
      {ready ? (
        <Btn size="sm" type="submit" busy={busy}>
          {same ? "Vérifier" : "Relier"}
        </Btn>
      ) : null}
    </form>
  );
}

/** The to-do as the server gives it, with how to read it again (after an action, the list must show the change). */
export type TodoSource = { data: TodoResult | null; error: unknown; loading: boolean; reload: () => Promise<void> | void };

export function useTodo(opts: { intervalMs?: number; onLoaded?: (d: TodoResult) => void } = {}): TodoSource {
  const todo = useLoad<TodoResult & { ok: boolean; error?: string }>(
    async () => {
      const res = await fetch("/api/orderbook/todo", { cache: "no-store" });
      const json = (await res.json()) as TodoResult & { ok: boolean; error?: string };
      if (!res.ok || !json.ok) throw new Error(json.error ?? "Liste indisponible.");
      return json;
    },
    [],
    { intervalMs: opts.intervalMs ?? 120_000 }
  );
  const onLoaded = opts.onLoaded;
  const data = todo.data;
  useEffect(() => {
    if (data && onLoaded) onLoaded(data);
  }, [data, onLoaded]);
  return todo;
}

/**
 * What needs a person, with the actions to fix it. `only` narrows it to one order, inside « Commandes ouvertes ».
 */
export function Todo({ isAdmin, only, onChanged, initialSearch }: { initialSearch?: string; isAdmin: boolean; only?: { channel: string; orderRef: string }; onChanged?: () => void }) {
  const todo = useTodo();
  return <TodoBody isAdmin only={only} onChanged={onChanged} todo={todo} initialSearch={initialSearch} />;
}

/**
 * The list and its gestures, on a to-do read elsewhere. `section` keeps one part of it (the owner's dashboard shows
 * the problems and the pairs to buy apart) and drops the card frame, its tabs and filters: the page around it names
 * the section.
 */
/** Tabs next to the issue kinds that show something else than order lines (the owner's dashboard: La Poste parcels). */
export type ExtraTabs = { tabs: { id: string; label: string; count: number; tone: "red" | "amber" | "slate" }[]; render: (id: string) => React.ReactNode };

export function TodoBody({ isAdmin, only, section, onChanged, todo, search, initialSearch, extra }: { search?: string; /** What the own search box starts with (a link to one order). */ initialSearch?: string; isAdmin: boolean; only?: { channel: string; orderRef: string }; section?: TodoSection; onChanged?: () => void; todo: TodoSource; extra?: ExtraTabs }) {
  const [kind, setKind] = useState<string | null>(null);
  const extraTabs = (extra?.tabs ?? []).filter((t) => t.count > 0);
  const extraOpen = extraTabs.some((t) => t.id === kind);
  const [expressOnly, setExpressOnly] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [holding, setHolding] = useState<{ u: TodoUnit; reason: string } | null>(null);
  const [closing, setClosing] = useState<{ u: TodoUnit; reason: string } | null>(null);
  const [capping, setCapping] = useState<{ u: TodoUnit; cap: string } | null>(null);
  const [shops, setShops] = useState<{ u: TodoUnit; result: WhereToBuyResult | null } | null>(null);
  const [entering, setEntering] = useState<{ u: TodoUnit; form: Supply } | null>(null);
  const [sourceFor, setSourceFor] = useState<TodoUnit | null>(null);
  const bestSources = useBestSources();
  const [shown, setShown] = useState(50);
  /** The screen's own search box, unless the page already has one. */
  const [ownSearch, setOwnSearch] = useState(initialSearch ?? "");
  const q = (search ?? ownSearch).trim().toLowerCase().replace(/^#/, "");

  const d = todo.data;
  // The part of the to-do this body shows (one order, one section of the dashboard, or all), then the person's filters.
  const scope = (d?.units ?? []).filter((u) => (only ? u.channel === only.channel && u.orderRef === only.orderRef : section ? sectionOf(u) === section : true));
  const inView = (u: TodoUnit) =>
    (!kind || u.issue.kind === kind) && (!q || [u.orderRef, u.channelOrderId, u.customerName, u.productName, u.gtin, u.sku, u.supplier.ref].some((v) => (v ?? "").toLowerCase().includes(q)));
  const rows = only ? scope : scope.filter((u) => inView(u) && (!expressOnly || u.express));
  const counts = section ? countsOf(scope) : d?.counts;
  // The express count of what the tab and the search show, not of the whole to-do: ticking it never shows fewer rows than it says.
  const expressInView = scope.filter((u) => u.express && inView(u)).length;
  const head = (u: TodoUnit) => `${u.orderRef} · ${u.productName}${u.sizeLabel ? ` ${u.sizeLabel}` : ""}`;

  const run = async (u: TodoUnit, call: () => Promise<Answer>, success: (a: Answer) => string) => {
    setBusy(u.id);
    setFailure(null);
    setDone(null);
    try {
      const a = await call();
      if (!a.ok) {
        setFailure(`${head(u)} : ${a.error ?? a.message ?? "échec."}`);
        return false;
      }
      setDone(`${head(u)} : ${success(a)}`);
      await todo.reload();
      onChanged?.();
      return true;
    } catch (err) {
      setFailure(`${head(u)} : ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setBusy(null);
    }
  };

  // Buyer actions (they can make the automatic buyer pay): admin only from the warehouse screens, checked by the route too.
  const buyerAction = (u: TodoUnit, body: Record<string, unknown>) =>
    post("/api/ops/tasks/action", { ...body, origin: "warehouse", lineKey: u.task!.lineKey, channel: u.task!.channel, orderRef: u.task!.orderRef, by: "commandes" }, { "x-resell-origin": "warehouse" });

  const release = (u: TodoUnit) => void run(u, () => buyerAction(u, { action: "release" }), (a) => a.message ?? "l'acheteur automatique réessaie au prochain passage.");
  const hold = async () => {
    if (!holding) return;
    const { u, reason } = holding;
    if (await run(u, () => buyerAction(u, { action: "hold", reason }), (a) => a.message ?? "en attente : l'acheteur automatique laisse cette ligne.")) setHolding(null);
  };
  const acceptCap = async () => {
    if (!capping) return;
    const { u, cap } = capping;
    const capChf = Number(cap);
    const sell = u.task?.sellChf ?? null;
    const lossPct = sell && sell > 0 && Number.isFinite(capChf) ? Math.round(((capChf - sell) / sell) * 1000) / 10 : null;
    if (!Number.isFinite(capChf) || capChf <= 0) {
      setFailure("Donner un plafond en francs.");
      return;
    }
    if (await run(u, () => buyerAction(u, { action: "accept_cap", capChf, lossPct, galaxusLineId: u.channel === "SHOPIFY" ? null : u.lineRef, maxUnits: 1 }), (a) => a.message ?? `plafond ${chf(capChf)} accepté : l'acheteur rachète dès que StockX passe dessous.`)) setCapping(null);
  };
  const openShops = async (u: TodoUnit) => {
    setShops({ u, result: null });
    // The size travels apart from the name: the shops are checked for this very size (Galaxus writes it at the end of the name).
    const q = new URLSearchParams({ ...(u.gtin ? { gtin: u.gtin } : {}), q: u.productName, ...(u.sizeLabel ? { size: u.sizeLabel } : {}), ...(u.sku ? { sku: u.sku } : {}) });
    try {
      const res = await fetch(`/api/orderbook/where-to-buy?${q}`, { cache: "no-store" });
      const json = (await res.json()) as WhereToBuyResult;
      setShops({ u, result: json.ok ? json : { ok: false, error: json.error || `Échec (${res.status}).` } });
    } catch (err) {
      setShops({ u, result: { ok: false, error: err instanceof Error ? err.message : String(err) } });
    }
  };
  /** « Meilleure source »: asked when opened, asked again after five minutes or after a failure. */
  const openSource = (u: TodoUnit) => {
    setSourceFor(u);
    const known = bestSources.byUnit[u.id];
    if (!known || (known !== "loading" && (!known.ok || Date.now() - Date.parse(known.at) > 5 * 60_000))) void bestSources.load(u.id);
  };
  const enter = async () => {
    if (!entering) return;
    const { u, form } = entering;
    const ok = await run(
      u,
      () =>
        post<Answer & { held?: boolean | null; holdError?: string | null; unit?: { stateLabel: string } }>("/api/orderbook/supply", {
          channel: u.channel,
          lineRef: u.lineRef,
          unitIndex: u.unitIndex,
          supplierName: form.supplierName || null,
          supplierRef: form.supplierRef || null,
          tracking: form.tracking || null,
          eta: form.eta || null,
          note: form.note || null,
          ...(form.hold && u.task ? { hold: { lineKey: u.task.lineKey, channel: u.task.channel, orderRef: u.task.orderRef } } : {}),
        }),
      (a) => {
        const r = a as Answer & { held?: boolean | null; holdError?: string | null; unit?: { stateLabel: string } };
        return `achat noté (${r.unit?.stateLabel ?? "noté"}).${r.held === true ? " L'acheteur automatique laisse cette ligne." : r.held === false ? ` L'acheteur automatique n'a pas pu être prévenu : ${r.holdError ?? "erreur"}.` : ""}`;
      }
    );
    if (ok) {
      setEntering(null);
      setShops(null);
      setSourceFor(null);
    }
  };
  const relink = (u: TodoUnit, stockxOrderNumber: string) => void run(u, () => post("/api/orderbook/relink", { unitId: u.id, stockxOrderNumber }), (a) => a.message ?? "achat relié.");
  const closeLine = async () => {
    if (!closing) return;
    const { u, reason } = closing;
    if (await run(u, () => post("/api/orderbook/close-line", { unitId: u.id, reason }), (a) => a.message ?? "position fermée chez nous.")) setClosing(null);
  };
  const alreadyShipped = (u: TodoUnit) => {
    if (!window.confirm(`${head(u)}\n\nCette paire est déjà partie chez le client ? Elle sort de la liste (rien n'est envoyé au canal).`)) return;
    void run(u, () => post("/api/orderbook/mark", { channel: u.channel, lineRef: u.lineRef, unitIndex: u.unitIndex, state: "HANDED_OVER", source: "OPERATOR", note: "Marquée expédiée à la main." }), () => "retirée de la liste.");
  };
  // A purchase a person knows more about than the jobs do: the parcel is here, or the supplier cancelled it.
  const received = (u: TodoUnit) => {
    if (!window.confirm(`${head(u)}\n\nLa paire est arrivée au dépôt ? Elle passe « arrivée » dans le carnet (la scanner ensuite pour l'étiqueter).`)) return;
    void run(u, () => post("/api/orderbook/supply", { channel: u.channel, lineRef: u.lineRef, unitIndex: u.unitIndex, received: true }), (a) => a.message ?? "paire marquée arrivée.");
  };
  const purchaseCancelled = (u: TodoUnit) => {
    if (!window.confirm(`${head(u)}\n\nL'achat chez ${u.supplier.name ?? "le fournisseur"} est annulé ? La paire repasse « à acheter » (l'acheteur automatique peut la racheter).`)) return;
    void run(u, () => post("/api/orderbook/supply", { channel: u.channel, lineRef: u.lineRef, unitIndex: u.unitIndex, cancel: true }), (a) => a.message ?? "achat annulé, paire à racheter.");
  };
  const bought = (u: TodoUnit) => Boolean(u.supplier.ref) && (u.state === "BOUGHT" || u.state === "IN_TRANSIT");
  const galaxus = (u: TodoUnit) => u.channel === "GALAXUS_DIRECT" || u.channel === "GALAXUS_WAREHOUSE";
  const entries = entriesOf(rows, d?.groups ?? [], kind === "TO_BUY" || section === "TO_BUY");
  const bare = Boolean(only);

  const unitRow = (u: TodoUnit) => (
    <li key={u.id} className="grid gap-3 px-4 py-3 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.6fr)_auto] lg:items-start">
      <div className="flex min-w-0 items-start gap-3">
        <Thumb src={u.imageUrl} size={44} />
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{u.productName}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">{[u.sizeLabel, u.gtin ?? "sans code-barres", u.sku].filter(Boolean).join(" · ")}</div>
          <div className="mt-1">
            <Chip tone={KIND[u.issue.kind].tone}>{KIND[u.issue.kind].label}</Chip>
            <span className="ml-2 text-xs text-slate-700 dark:text-slate-300">{u.issue.text}</span>
          </div>
        </div>
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="select-all font-semibold tabular-nums">{galaxus(u) && u.channelOrderId ? u.channelOrderId : u.orderRef}</span>
          <Chip tone="slate">{u.channelLabel}</Chip>
          {u.express ? <Chip tone="blue">Express</Chip> : null}
        </div>
        <div className="text-xs text-slate-500 dark:text-slate-400">
          {[u.channelOrderId && u.channelOrderId !== u.orderRef ? (galaxus(u) ? `bon de livraison ${u.orderRef}` : `n° ${u.channelOrderId}`) : null, u.customerName, u.countryCode, `commandée ${fmtAge(u.orderedAt)}`].filter(Boolean).join(" · ")}
        </div>
        <div className="text-xs text-slate-500 dark:text-slate-400">{u.stateLabel}</div>
      </div>
      <div className="min-w-0 space-y-1">
        <BuyerWord u={u} />
        <SupplierWord u={u} />
        <BestSourceWord state={bestSources.byUnit[u.id]} />
        <Relink u={u} busy={busy === u.id} onSubmit={(n) => relink(u, n)} />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 lg:flex-col lg:items-stretch">
        {isAdmin && u.task?.actions.includes("release") ? (
          <Btn size="sm" variant="primary" busy={busy === u.id} onClick={() => release(u)} title="L'acheteur automatique réessaie cette ligne au prochain passage">
            Relancer l'achat
          </Btn>
        ) : null}
        {isAdmin && u.task?.actions.includes("accept_cap") ? (
          <Btn size="sm" busy={busy === u.id} onClick={() => setCapping({ u, cap: String(u.task?.bestBuyChf != null ? Math.ceil(u.task.bestBuyChf * 1.02) : u.task?.sellChf != null ? Math.ceil(u.task.sellChf) : "") })}>
            Accepter un prix
          </Btn>
        ) : null}
        {u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED" ? <ElsewhereChip tag={u.elsewhere} /> : null}
        {u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED" ? (
          <Btn size="sm" busy={busy === u.id} onClick={() => openSource(u)} title="Le fournisseur connu le moins cher pour cette paire, l'économie par rapport à StockX et la marge nette">
            Meilleure source
          </Btn>
        ) : null}
        <Btn size="sm" busy={busy === u.id} onClick={() => void openShops(u)} title="Les boutiques dont la fiche porte ce code-barres">
          Où acheter ailleurs
        </Btn>
        {/* A bought pair is followed by the StockX and parcel jobs: nothing to press. */}
        {!u.supplier.ref ? (
          <Btn size="sm" busy={busy === u.id} onClick={() => setEntering({ u, form: emptySupply(u) })} title="Pour une paire achetée ailleurs : fournisseur, référence, numéro de colis">
            Saisir l'achat
          </Btn>
        ) : null}
        {bought(u) ? (
          <Btn size="sm" busy={busy === u.id} onClick={() => received(u)} title="Le colis du fournisseur est là : la paire passe « arrivée », à scanner ensuite">
            Reçue
          </Btn>
        ) : null}
        {bought(u) ? (
          <Btn size="sm" variant="ghost" busy={busy === u.id} onClick={() => purchaseCancelled(u)} title="Le fournisseur a annulé ou remboursé l'achat : la paire repasse à acheter">
            Achat annulé (à racheter)
          </Btn>
        ) : null}
        {isAdmin && u.task?.actions.includes("hold") ? (
          <Btn size="sm" variant="ghost" busy={busy === u.id} onClick={() => setHolding({ u, reason: "" })}>
            Mettre en attente
          </Btn>
        ) : null}
        {isAdmin && !u.supplier.ref ? (
          <Btn size="sm" variant="ghost" busy={busy === u.id} onClick={() => alreadyShipped(u)} title="La paire est déjà chez le client : la ligne sort de la liste">
            Déjà expédiée
          </Btn>
        ) : null}
        {galaxus(u) && !u.supplier.ref ? (
          <Btn size="sm" variant="ghost" busy={busy === u.id} onClick={() => setClosing({ u, reason: "" })} title="Tu l'as annulée dans le portail fournisseur Galaxus : la position se ferme chez nous, la paire sort du carnet, l'acheteur la laisse">
            Annulée sur le portail Galaxus
          </Btn>
        ) : null}
      </div>
    </li>
  );

  const body = (
    <>
      {failure ? (
        <Notice tone="red" className="mx-4 mt-3">
          {failure}
        </Notice>
      ) : null}
      {done ? (
        <Notice tone="green" className="mx-4 mt-3">
          {done}
        </Notice>
      ) : null}
      {!d ? (
        <div className="p-4">{todo.error ? <ErrorNote error={todo.error} onRetry={() => void todo.reload()} /> : <Loading label="Lecture du carnet et de l'acheteur…" />}</div>
      ) : (
        <>
          {d.warnings.map((w) => (
            <Notice key={w} tone="amber" className="mx-4 mt-3">
              {w}
            </Notice>
          ))}
          {bare || !counts ? null : (
          <>
          {ORDER.filter((k) => counts[k] > 0).length > 1 || extraTabs.length > 0 ? (
            <Tabs<string>
              tabs={[
                { id: "ALL", label: "Tout", count: counts.total },
                ...ORDER.filter((k) => counts[k] > 0).map((k) => ({ id: k as string, label: section === "PROBLEM" && k === "TO_BUY" ? "Pas achetée" : KIND[k].label, count: counts[k], tone: KIND[k].tone })),
                ...extraTabs,
              ]}
              value={kind && (extraOpen || ORDER.includes(kind as TodoIssueKind)) ? kind : "ALL"}
              onChange={(id) => setKind(id === "ALL" ? null : id)}
            />
          ) : null}
          <div className="flex flex-wrap items-center gap-2 px-4 py-3">
            {search === undefined ? (
              <input
                value={ownSearch}
                onChange={(e) => setOwnSearch(e.target.value)}
                placeholder="Chercher : commande, client, article, n° StockX"
                aria-label="Chercher dans la liste"
                className="w-80 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900"
              />
            ) : null}
            <Toggle checked={expressOnly} onChange={setExpressOnly} label={`Express seulement (${expressInView})`} />
            {counts.restock > 0 ? (
              <Chip tone="red" title="Unités vendues au-delà du stock, à commander">
                Réassort : {counts.restock}
              </Chip>
            ) : null}
            <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">Carnet lu le {fmtDateTime(d.at)}</span>
          </div>
          </>
          )}
          {extraOpen && extra && kind ? (
            extra.render(kind)
          ) : rows.length === 0 ? (
            <div className="px-4 pb-4">
              <EmptyState title={only ? "Rien à corriger : l'achat suit son cours." : section === "PROBLEM" ? "Aucun problème : l'acheteur automatique a tout acheté, rien d'annulé ni en retard." : section === "TO_BUY" ? "Rien à acheter : tout est acheté, en route ou en rayon." : d.counts.total === 0 ? "Rien à traiter : tout est acheté, en route ou en rayon." : "Rien ici avec ces filtres."} />
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {entries.slice(0, shown).map((e) =>
                e.group ? (
                  <li key={e.group.key}>
                    <details>
                      <summary className="grid cursor-pointer list-none gap-3 px-4 py-3 hover:bg-slate-50 dark:hover:bg-slate-800/40 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.6fr)_auto] lg:items-center [&::-webkit-details-marker]:hidden">
                        <div className="flex min-w-0 items-center gap-3">
                          <Thumb src={e.group.imageUrl} size={44} />
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{e.group.productName}</div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">{[e.group.sizeLabel, e.group.gtin ?? "sans code-barres"].filter(Boolean).join(" · ")}</div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-base font-semibold tabular-nums text-slate-900 dark:text-slate-100">× {e.units.length}</span>
                          <Chip tone={KIND.TO_BUY.tone}>{KIND.TO_BUY.label}</Chip>
                          {e.units.some((u) => u.oversold) ? (
                            <Chip tone="red" title="Vendu au-delà du stock">
                              Réassort
                            </Chip>
                          ) : null}
                          {e.units.some((u) => u.express) ? <Chip tone="blue">Express</Chip> : null}
                          <ElsewhereChip tag={e.units.find((u) => u.elsewhere)?.elsewhere ?? null} />
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {[`${new Set(e.units.map((u) => `${u.channel}:${u.orderRef}`)).size} commande(s)`, `la plus ancienne ${fmtAge(e.units.reduce((a, u) => (u.orderedAt < a ? u.orderedAt : a), e.units[0].orderedAt))}`, e.group.onShelf > 0 ? `${e.group.onShelf} en rayon, déjà prises` : null].filter(Boolean).join(" · ")}
                        </div>
                        <span className="text-xs text-slate-400">Détail</span>
                      </summary>
                      <ul className="divide-y divide-slate-100 border-t border-slate-100 bg-slate-50/50 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900/40">{e.units.map(unitRow)}</ul>
                    </details>
                  </li>
                ) : (
                  unitRow(e.u)
                )
              )}
            </ul>
          )}
          {entries.length > shown ? (
            <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <span>
                {shown} lignes affichées sur {entries.length}.
              </span>
              <Btn onClick={() => setShown((v) => v + 50)}>Afficher la suite</Btn>
            </div>
          ) : null}
        </>
      )}

      {holding ? (
        <Modal
          open
          title="Mettre en attente"
          onClose={() => setHolding(null)}
          footer={
            <>
              <Btn onClick={() => setHolding(null)}>Annuler</Btn>
              <Btn variant="primary" busy={busy === holding.u.id} onClick={() => void hold()}>
                Mettre en attente
              </Btn>
            </>
          }
        >
          <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">{head(holding.u)} : l'acheteur automatique laisse cette ligne jusqu'à ce qu'on la relance.</p>
          <Field label="Pourquoi (facultatif)">
            <input className={inputCls} value={holding.reason} onChange={(e) => setHolding({ ...holding, reason: e.target.value })} placeholder="Client contacté, attente de réponse…" />
          </Field>
        </Modal>
      ) : null}

      {closing ? (
        <Modal
          open
          title="Annulée sur le portail Galaxus"
          onClose={() => setClosing(null)}
          footer={
            <>
              <Btn onClick={() => setClosing(null)}>Annuler</Btn>
              <Btn variant="primary" busy={busy === closing.u.id} onClick={() => void closeLine()}>
                Fermer la position chez nous
              </Btn>
            </>
          }
        >
          <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">
            {head(closing.u)} : à faire seulement après l'annulation dans le portail fournisseur Galaxus. Chez nous la position se ferme, ses paires encore ouvertes sortent du carnet et l'acheteur automatique ne la tente plus. Rien n'est envoyé à Galaxus.
          </p>
          <Field label="Pourquoi (facultatif)">
            <input className={inputCls} value={closing.reason} onChange={(e) => setClosing({ ...closing, reason: e.target.value })} placeholder="Trop en retard, annulée par le fournisseur…" />
          </Field>
        </Modal>
      ) : null}

      {capping ? (
        <Modal
          open
          title="Accepter un prix d'achat"
          onClose={() => setCapping(null)}
          footer={
            <>
              <Btn onClick={() => setCapping(null)}>Annuler</Btn>
              <Btn variant="primary" busy={busy === capping.u.id} onClick={() => void acceptCap()}>
                Accepter ce plafond
              </Btn>
            </>
          }
        >
          <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">
            {head(capping.u)} · vente {chf(capping.u.task?.sellChf ?? null)}
            {capping.u.task?.bestBuyChf != null ? ` · meilleur achat StockX ${chf(capping.u.task.bestBuyChf)}` : ""}. L'acheteur automatique rachète dès que le total StockX passe sous ce plafond.
          </p>
          <Field label="Plafond tout compris (CHF)">
            <input className={inputCls} type="number" min={1} max={5000} value={capping.cap} onChange={(e) => setCapping({ ...capping, cap: e.target.value })} />
          </Field>
          {(() => {
            const sell = capping.u.task?.sellChf ?? null;
            const n = Number(capping.cap);
            const loss = sell && sell > 0 && Number.isFinite(n) ? Math.round(((n - sell) / sell) * 1000) / 10 : null;
            return loss != null && loss > 0 ? <p className={`mt-2 text-xs ${loss > 10 ? "text-red-700" : "text-amber-700"}`}>Perte {loss} % sur la vente{loss > 10 ? " : au-delà de 10 %, c'est une décision admin." : "."}</p> : null;
          })()}
        </Modal>
      ) : null}

      {shops ? (
        <Modal
          open
          title="Où acheter ailleurs"
          wide
          onClose={() => setShops(null)}
          footer={
            <>
              <Btn onClick={() => setShops(null)}>Fermer</Btn>
              <Btn variant="primary" onClick={() => setEntering({ u: shops.u, form: emptySupply(shops.u) })}>
                Saisir l'achat
              </Btn>
            </>
          }
        >
          <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">
            {head(shops.u)}
            {shops.u.gtin ? ` · ${shops.u.gtin}` : ""}. Seules les boutiques dont la fiche porte ce code-barres sont montrées. Rien n'est acheté ici.
            {shops.u.task?.bestBuyChf != null ? ` Meilleur achat StockX connu : ${chf(shops.u.task.bestBuyChf)}.` : ""}
          </p>
          {!shops.result ? (
            <Loading label="Recherche des boutiques dans 8 pays, puis lecture de chaque fiche produit (jusqu'à une minute)…" />
          ) : !shops.result.ok ? (
            <Notice tone="amber">{shops.result.error}</Notice>
          ) : shops.result.offers.length === 0 && !shops.result.listings?.length ? (
            <EmptyState title="Aucune boutique ne vend ce code-barres.">
              {shops.result.checked > 0 ? `${shops.result.checked} fiche(s) de boutique lue(s).` : "Google ne connaît aucune boutique pour cet article."}
            </EmptyState>
          ) : (
            <div className="space-y-4">
              {shops.result.offers.length > 0 ? (
                <section>
                  <h3 className="mb-1 text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Achetable maintenant{shops.result.size ? ` en ${shops.result.size}` : ""} ({shops.result.offers.length})
                  </h3>
                  <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
                    {shops.result.offers.map((o, i) => (
                      <li key={`${o.seller}-${i}`} className="flex flex-wrap items-center gap-3 py-2">
                        <span className="min-w-[10rem] font-semibold">
                          {o.seller}
                          {o.isSelf ? <Chip tone="slate" className="ml-1.5">nous</Chip> : null}
                        </span>
                        <span className="tabular-nums">
                          {o.price != null ? `${o.price.toFixed(2)} ${o.currency ?? "(devise à vérifier)"}` : "prix sur la boutique"}
                          {o.priceChf != null && o.currency !== "CHF" ? <span className="ml-1 text-xs text-slate-500 dark:text-slate-400">≈ {chf(o.priceChf)}</span> : null}
                          {o.shipChf != null ? <span className="ml-1 text-xs text-slate-500 dark:text-slate-400">+ port {chf(o.shipChf)}</span> : null}
                        </span>
                        <DeliveryChip d={o.delivery} />
                        {o.verdict === "GTIN_IN_STOCK" ? <Chip tone="green" title={o.evidence}>code-barres identique, en stock</Chip> : o.verdict === "SIZE_IN_STOCK" ? <Chip tone="blue" title={o.evidence}>taille {o.sizeSeen ?? ""} vue en stock</Chip> : <Chip tone="amber" title={o.evidence}>code-barres vu, stock non vérifié</Chip>}
                        {o.priceChf != null && shops.u.task?.bestBuyChf != null && o.priceChf < shops.u.task.bestBuyChf ? <Chip tone="green">moins cher que StockX</Chip> : null}
                        {o.title ? <span className="min-w-0 flex-1 truncate text-xs text-slate-500 dark:text-slate-400" title={o.title}>{o.title}</span> : null}
                        {o.checkoutUrl ? (
                          <a
                            className={o.direct ? "inline-flex min-h-[36px] items-center rounded-lg border border-[#02B334] bg-[#02C73A] px-3 text-xs font-semibold text-slate-950 hover:bg-[#02B334]" : "text-sm underline"}
                            href={o.checkoutUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={o.direct ? "Ouvre le panier de la boutique avec cette taille ; la boutique confirme la disponibilité au paiement" : "Ouvre la fiche de la boutique sur cette offre"}
                          >
                            {o.direct ? "Ouvrir le panier" : "Voir l'offre →"}
                          </a>
                        ) : null}
                        <Btn size="sm" className="ml-auto" onClick={() => setEntering({ u: shops.u, form: emptySupply(shops.u, o.seller) })}>
                          Acheté ici
                        </Btn>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {shops.result.listings?.length ? (
                <section>
                  <h3 className="mb-1 text-sm font-semibold text-slate-900 dark:text-slate-100">Autres pistes Google Shopping, tous pays (non vérifiées)</h3>
                  <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
                    {shops.result.listings.map((l, i) => (
                      <li key={`${l.seller}-${i}`} className="flex flex-wrap items-center gap-3 py-1.5">
                        <span className="min-w-[10rem] font-semibold">{l.seller ?? "Boutique"}</span>
                        <span className="tabular-nums">{l.priceChf != null ? `≈ ${chf(l.priceChf)}` : "prix à voir"}</span>
                        {l.title ? <span className="min-w-0 flex-1 truncate text-xs text-slate-500 dark:text-slate-400" title={l.title}>{l.title}</span> : null}
                        {l.url ? (
                          <a className="text-sm underline" href={l.url} target="_blank" rel="noopener noreferrer" title="Taille, stock et livraison à vérifier sur la boutique">
                            {l.searchLink ? "Chercher →" : "Voir →"}
                          </a>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          )}
          {shops.result?.ok ? (
            <p className="mt-3 text-xs text-slate-500">
              {shops.result.cached ? `Résultat d'une recherche faite à ${fmtDateTime(shops.result.at)}.` : "Recherche faite à l'instant."}
              {shops.result.notes.length ? ` ${shops.result.notes.join(" ")}` : ""}
            </p>
          ) : null}
          {/* Every price kept for this barcode: past searches, prices noted in a store, supplier lines. */}
          <PriceHistory gtin={shops.u.gtin} reloadKey={shops.result ? "done" : "pending"} quiet className="mt-4 border-t border-slate-100 pt-3 dark:border-slate-800" />
        </Modal>
      ) : null}

      {sourceFor ? (
        <BestSourceDrawer
          title={head(sourceFor)}
          subtitle={sourceFor.gtin}
          state={bestSources.byUnit[sourceFor.id]}
          onClose={() => setSourceFor(null)}
          onRetry={() => void bestSources.load(sourceFor.id)}
          onGoogle={() => {
            const u = sourceFor;
            setSourceFor(null);
            void openShops(u);
          }}
          onBought={(supplier) => setEntering({ u: sourceFor, form: emptySupply(sourceFor, supplier) })}
        />
      ) : null}

      {entering ? (
        <Modal
          open
          title="Achat fait ailleurs"
          onClose={() => setEntering(null)}
          footer={
            <>
              <Btn onClick={() => setEntering(null)}>Annuler</Btn>
              <Btn variant="primary" busy={busy === entering.u.id} onClick={() => void enter()}>
                Noter l'achat dans le carnet
              </Btn>
            </>
          }
        >
          <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">{head(entering.u)} : la paire passe « achetée », ou « en route » avec un numéro de colis. Le canal ne l'effacera pas.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Fournisseur">
              <input className={inputCls} value={entering.form.supplierName} onChange={(e) => setEntering({ ...entering, form: { ...entering.form, supplierName: e.target.value } })} placeholder="Zalando, Ochsner, magasin…" autoFocus />
            </Field>
            <Field label="Référence de la commande fournisseur">
              <input className={inputCls} value={entering.form.supplierRef} onChange={(e) => setEntering({ ...entering, form: { ...entering.form, supplierRef: e.target.value } })} placeholder="Numéro de commande chez le fournisseur" />
            </Field>
            <Field label="Numéro de colis (si connu)">
              <input className={inputCls} value={entering.form.tracking} onChange={(e) => setEntering({ ...entering, form: { ...entering.form, tracking: e.target.value } })} placeholder="1Z…, 99.00…, JJD…" />
            </Field>
            <Field label="Livraison promise">
              <input className={inputCls} type="date" value={entering.form.eta} onChange={(e) => setEntering({ ...entering, form: { ...entering.form, eta: e.target.value } })} />
            </Field>
          </div>
          <div className="mt-3">
            <Field label="Note (facultatif)">
              <input className={inputCls} value={entering.form.note} onChange={(e) => setEntering({ ...entering, form: { ...entering.form, note: e.target.value } })} placeholder="Prix payé, qui a acheté…" />
            </Field>
          </div>
          {entering.u.task ? (
            <div className="mt-3">
              <Toggle checked={entering.form.hold} onChange={(v) => setEntering({ ...entering, form: { ...entering.form, hold: v } })} label="Dire à l'acheteur automatique de laisser cette ligne" />
            </div>
          ) : null}
          {!entering.form.supplierRef ? <p className="mt-2 text-xs text-slate-500">Avec la référence de la commande fournisseur, le numéro de colis pourra être cherché dans la boîte mail de commande.</p> : null}
        </Modal>
      ) : null}
    </>
  );

  // Inside a section of the owner's dashboard the page draws the frame; elsewhere the to-do is its own card.
  if (section) return <div className="-mx-4">{body}</div>;
  return (
    <Card
      flush
      className="mb-4"
      title={only ? `Régler la commande ${only.orderRef}` : `À traiter aujourd'hui${d ? ` (${d.counts.total})` : ""}`}
      subtitle={only ? undefined : "Ce que l'acheteur automatique n'a pas réussi, les achats annulés, les colis sans numéro, les livraisons en retard."}
      actions={
        <span className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          {d?.buyer ? <BuyerStatusWord buyer={d.buyer} /> : null}
          <Btn size="sm" onClick={() => void todo.reload()} busy={todo.loading}>
            Actualiser
          </Btn>
        </span>
      }
    >
      {body}
    </Card>
  );
}

/** The automatic buyer in one line: running or not, what it spent today against its cap. */
export function BuyerStatusWord({ buyer }: { buyer: NonNullable<TodoResult["buyer"]> }) {
  return (
    <span title={buyer.heartbeatAt ? `Dernier signe de vie ${fmtDateTime(buyer.heartbeatAt)}` : undefined}>
      Acheteur automatique : {buyer.halted ? `arrêté (${buyer.halted})` : buyer.on ? (buyer.alive ? "en marche" : "en marche, sans signe de vie") : "éteint"}
      {buyer.spentChf != null ? ` · dépensé ${chf(buyer.spentChf)}${buyer.spendCapChf != null ? ` / ${chf(buyer.spendCapChf)}` : ""}` : ""}
    </span>
  );
}
