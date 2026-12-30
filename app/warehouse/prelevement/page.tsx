"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ShippingBoard } from "@/lib/warehouse/shipping";
import type { ScanResolution } from "@/lib/warehouse/units";
import { errorMessage, newOpKey, whGesture, whGet, SCAN_TIMEOUT_MS } from "../_lib/api";
import { markBook } from "../_lib/book";
import { useWarehouse } from "../_lib/context";
import { shortRefOf } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, ShadowBadge, Tabs, Thumb, cx } from "../_components/ui";
import { decideBoxPick, decideGtinPick, decidePick, linesPicked, linesToPick, locationLabel, nextStop, stopsOf, type PickLine } from "./pick";

type TabId = "todo" | "done";
type Place = { code: string; label: string };

function Line({ line, action }: { line: PickLine; action?: ReactNode }) {
  return (
    <li className="grid gap-3 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800 sm:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)_auto] sm:items-center">
      <div className="flex min-w-0 items-center gap-3">
        <Thumb src={line.imageUrl} size={64} alt={line.productName} />
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{line.productName}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-sm">
            {line.sizeLabel ? <span className="font-semibold text-slate-900 dark:text-slate-100">{line.sizeLabel}</span> : null}
            <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{shortRefOf(line.pair.unitId)}</span>
            {line.pair.ownerName ? <span className="text-xs text-slate-500 dark:text-slate-400">{line.pair.ownerName}</span> : null}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-100">{line.orderRef}</span>
        <Chip>{line.channelLabel}</Chip>
        {line.express ? <Chip tone="amber">Express</Chip> : null}
      </div>
      <div className="sm:text-right">{action}</div>
    </li>
  );
}

/** Pairs to take from the shelves for the open orders, in the order of the walk. A pair is taken by its scan. */
export default function PickingPage() {
  const wh = useWarehouse();
  const board = useLoad<ShippingBoard>(() => whGet("shipping/board"), [], { intervalMs: 60_000 });
  const [tab, setTab] = useState<TabId>("todo");
  const [place, setPlace] = useState<Place | null>(null);
  // "Introuvable" asks for a second click on the same line.
  const [doubt, setDoubt] = useState<string | null>(null);

  const d = board.data?.available ? board.data : null;
  const rows = useMemo(() => d?.rows ?? [], [d]);
  const todo = useMemo(() => linesToPick(rows), [rows]);
  const done = useMemo(() => linesPicked(rows), [rows]);
  const stops = useMemo(() => stopsOf(todo), [todo]);

  // The location is left once nothing remains to take there.
  useEffect(() => {
    if (place && !todo.some((l) => l.pair.locationCode === place.code)) setPlace(null);
  }, [place, todo]);

  useEffect(() => {
    if (!doubt) return;
    const timer = window.setTimeout(() => setDoubt(null), 4000);
    return () => window.clearTimeout(timer);
  }, [doubt]);

  // The pair scanned is the one the line expects, or an identical one: it is reserved for the line when the board only
  // proposed a pair, and the reservation moves to it when it is another identical pair (the server refuses any other).
  const take = async (line: PickLine, unitId: string, where?: string | null) => {
    // Sent also when the line already holds this pair: the server keeps the reservation and records that a person took
    // it. Without that trace, an order cancelled later gave the pair back « before preparation » and showed it on its
    // shelf while it lay on the cart. A refusal of that repeat changes nothing.
    const held = line.pair.allocationId !== null && line.pair.unitId === unitId;
    const reserving = whGesture("shipping/reserve", { opKey: newOpKey("pk"), unitId, channel: line.channel, lineRef: line.lineRef });
    await (held ? reserving.catch(() => undefined) : reserving);
    const book = await markBook(line, "PICKED", { note: `Prélevée en rayon (${where ?? locationLabel(line.pair)}).` });
    const next = nextStop(rows, line);
    const head = `${line.orderRef} · ${line.productName}${line.sizeLabel ? ` ${line.sizeLabel}` : ""}`;
    if (book.ok) flow.notify("ok", "Prélevée", next ? `${head} · suivant : ${next}` : head);
    else flow.notify("warn", "Paire réservée, carnet non mis à jour", book.error);
    await board.reload();
  };

  // A box of identical pieces: one scan (box label or article barcode) takes ONE piece; the screen says how many are left.
  const takeBox = async (line: PickLine, left: number, total: number) => {
    const reserving = whGesture("shipping/reserve", { opKey: newOpKey("pk"), unitId: line.pair.unitId, channel: line.channel, lineRef: line.lineRef });
    await (line.pair.allocationId === null ? reserving : reserving.catch(() => undefined));
    const book = await markBook(line, "PICKED", { note: `Prélevée dans la boîte ${line.pair.caseCode ?? ""} (${locationLabel(line.pair)}).` });
    const head = `${line.orderRef} · ${line.productName}${line.sizeLabel ? ` ${line.sizeLabel}` : ""}`;
    const next = nextStop(rows, line);
    if (!book.ok) flow.notify("warn", "Pièce réservée, carnet non mis à jour", book.error);
    else if (left > 0) flow.notify("info", `Pièce ${total - left}/${total} prise : encore ${left} à scanner`, `${head} · même boîte (${locationLabel(line.pair)})`);
    else flow.notify("ok", total > 1 ? `Les ${total} pièces sont prises` : "Pièce prise", next ? `${head} · suivant : ${next}` : head);
    await board.reload();
  };

  const flow = useScanFlow(async (code) => {
    const res = await whGet<ScanResolution>("scan", { code }, { timeoutMs: SCAN_TIMEOUT_MS });
    if (res.kind === "GTIN") {
      // The article barcode: a piece of a box is taken like with the box label; a pair is taken by its own label.
      const g = res.resolution;
      const box = decideGtinPick(rows, place?.code ?? null, [g.gtin, g.status === "ITEM" ? g.item.gtin : null]);
      if (box.kind === "PICK_BOX") return takeBox(box.line, box.left, box.total);
      if (box.kind === "SCAN_PAIR_LABEL") return flow.notify("warn", "Scanner l'étiquette de la paire, pas le code-barres de la boîte.", box.label);
      return flow.notify("error", "Ce code-barres n'est pas à prélever.", `Code lu : ${g.gtin}`);
    }
    if (res.kind !== "LOCATION" && res.kind !== "UNIT") {
      flow.notify("warn", "Scanner un emplacement ou une paire.", "hint" in res ? res.hint : undefined);
      return;
    }
    if (res.kind === "UNIT" && res.case) {
      const box = decideBoxPick(rows, res.case.presentUnitIds);
      if (box.kind === "PICK_BOX") {
        await takeBox(box.line, box.left, box.total);
        return;
      }
    }
    const decision = decidePick(
      rows,
      place?.code ?? null,
      res.kind === "LOCATION" ? { kind: "LOCATION", code: res.location.code, label: res.location.shortCode || res.location.code } : { kind: "UNIT", unitId: res.unit.id, gtin: res.unit.itemGtin }
    );
    switch (decision.kind) {
      case "AT_LOCATION":
        setPlace({ code: decision.code, label: decision.label });
        setTab("todo");
        flow.notify("info", decision.label, decision.count > 1 ? `${decision.count} paires` : "1 paire");
        return;
      case "NOTHING_HERE":
        flow.notify("warn", "Rien à prélever ici.", decision.label);
        return;
      case "LOCATION_FIRST":
        flow.notify("warn", "Scanner d'abord l'emplacement.", decision.label);
        return;
      case "ALREADY_PICKED":
        flow.notify("info", "Déjà prélevée.", decision.line.orderRef);
        return;
      case "PICK_TWIN":
        await take(decision.line, decision.unitId, res.kind === "UNIT" ? (res.unit.currentLocationShortCode ?? res.unit.currentLocationCode ?? null) : null);
        return;
      case "NOT_EXPECTED":
        flow.notify("error", "Cette paire n'est pas à prélever.", res.kind === "UNIT" ? `${res.unit.itemName}${res.unit.itemSizeLabel ? ` ${res.unit.itemSizeLabel}` : ""}` : undefined);
        return;
      case "PICK":
        await take(decision.line, decision.unitId);
        return;
    }
  });

  // The pair is not on its shelf: it leaves the available stock (nothing is deleted), a check is opened,
  // and the order gets another pair or goes back to buying.
  const notFound = (line: PickLine) =>
    flow.run(async () => {
      setDoubt(null);
      if (line.pair.allocationId) {
        await whGesture(`sales/allocations/${line.pair.allocationId}/release`, { opKey: newOpKey("al"), reason: "Paire introuvable au prélèvement" });
      }
      try {
        await whGesture(`units/${line.pair.unitId}/missing`, { opKey: newOpKey("ms"), reason: `Introuvable au prélèvement (commande ${line.orderRef})` });
        flow.notify("warn", "Paire signalée introuvable.", `${line.orderRef} · ${shortRefOf(line.pair.unitId)} · à contrôler`);
      } catch (err) {
        flow.notify("error", "Paire non signalée.", errorMessage(err));
      }
      await board.reload();
    });

  if (!board.data) return board.error ? <ErrorNote error={board.error} onRetry={() => void board.reload()} /> : <Loading label="Lecture des commandes…" />;

  const busy = flow.busy || wh.readOnly;

  return (
    <>
      <PageHeader title="Prélèvement" actions={wh.config?.flags.shipLive === true ? null : <ShadowBadge />} />

      <div className="mb-4 space-y-3">
        <ScanInput prompt={place ? `Scanner la paire · ${place.label}` : "Scanner l'emplacement"} busy={flow.busy} disabled={wh.readOnly} onScan={flow.submit} onEscape={() => setPlace(null)} />
        <FeedbackBanner feedback={flow.feedback} />
        {!board.data.available ? <Notice tone="amber">{board.data.reason}</Notice> : null}
        {d?.warnings.map((w) => (
          <Notice key={w} tone="red">
            {w}
          </Notice>
        ))}
        {d && !d.reservationsEnabled ? <Notice tone="amber">Consultation seule sur cette installation.</Notice> : null}
      </div>

      {d ? (
        <>
          <Tabs<TabId>
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "todo", label: "À prélever", count: todo.length, tone: "amber" },
              { id: "done", label: "Prélevées", count: done.length },
            ]}
          />
          <Card flush className="mt-3">
            {tab === "todo" ? (
              todo.length === 0 ? (
                <EmptyState title="Rien à prélever" />
              ) : (
                stops.map((stop) => {
                  const here = place !== null && stop.code === place.code;
                  return (
                    <section key={stop.code ?? "none"} className={cx("border-b border-slate-200 last:border-0 dark:border-slate-800", here && "bg-[#E6F9EB]/50 dark:bg-emerald-950/20")}>
                      <header className={cx("flex items-baseline gap-3 border-l-4 px-4 py-2", here ? "border-[#02C73A]" : "border-transparent")}>
                        <span className="font-mono text-xl font-bold tracking-wide text-slate-900 dark:text-slate-100">{stop.label}</span>
                        <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">{stop.lines.length}</span>
                      </header>
                      <ul>
                        {stop.lines.map((line) => (
                          <Line
                            key={line.key}
                            line={line}
                            action={
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => (doubt === line.key ? void notFound(line) : setDoubt(line.key))}
                                className={cx(
                                  "min-h-[36px] rounded-md px-2 text-xs disabled:opacity-50",
                                  doubt === line.key ? "bg-red-600 font-semibold text-white" : "text-slate-400 hover:text-red-700 dark:text-slate-500 dark:hover:text-red-400"
                                )}
                              >
                                {doubt === line.key ? "Confirmer" : "Introuvable"}
                              </button>
                            }
                          />
                        ))}
                      </ul>
                    </section>
                  );
                })
              )
            ) : done.length === 0 ? (
              <EmptyState title="Aucune paire prélevée" />
            ) : (
              <ul>
                {done.map((line) => (
                  <Line key={line.key} line={line} />
                ))}
              </ul>
            )}
          </Card>
        </>
      ) : null}
    </>
  );
}
