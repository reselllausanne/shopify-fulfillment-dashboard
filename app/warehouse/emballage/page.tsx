"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { PresentOutcome } from "@/app/lib/labelPresent";
import { usePackingSession } from "@/app/lib/usePackingSession";
import type { ShippingBoard, ShippingRow, ShippingScan } from "@/lib/warehouse/shipping";
import { errorMessage, newOpKey, whGesture, whGet, whPost } from "../_lib/api";
import { markBook } from "../_lib/book";
import { useWarehouse } from "../_lib/context";
import { shortRefOf } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, Tabs, Td, Th, Thumb, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";
import { isPicked, locationLabel } from "../prelevement/pick";
import {
  BOX_CHANNEL,
  SHELF_PAIR_NEEDS_LABEL,
  boxEntriesOf,
  boxRejectWords,
  boxUnitOf,
  chooseRow,
  isHere,
  orderParcelKey,
  parcelsOf,
  sessionParcelKey,
  sessionUnitKey,
  shelfPairNeedsLabel,
  type PackEntry,
  type Parcel,
  type ScanSessionEntry,
} from "./pack";
import { addToBox, closeBox, shipParcel } from "./ship";

type TabId = "here" | "coming" | "other";
const STORAGE_KEY = "warehouse.emballage.v1";
const PAGE = 100;

const PRINTED: Record<PresentOutcome["how"], string> = {
  cups: "Étiquette imprimée.",
  qz: "Étiquette imprimée.",
  browser: "Impression ouverte.",
  preview: "Aperçu de l'étiquette ouvert.",
  none: "Étiquette non imprimée.",
};

const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });
const headOf = (r: ShippingRow) => `${r.productName}${r.sizeLabel ? ` ${r.sizeLabel}` : ""}`;

function Article({ r, size = 56 }: { r: ShippingRow; size?: number }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Thumb src={r.imageUrl} size={size} alt={r.productName} />
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{r.productName}</div>
        <div className="text-xs text-slate-500 dark:text-slate-400">{[r.sizeLabel, r.gtin].filter(Boolean).join(" · ")}</div>
      </div>
    </div>
  );
}

function Where({ r }: { r: ShippingRow }) {
  if (isPicked(r) && r.pair) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="green">Prélevée</Chip>
        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{shortRefOf(r.pair.unitId)}</span>
      </div>
    );
  }
  if (r.step === "ARRIVED") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="blue">Arrivée</Chip>
        {r.tracking ? <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{r.tracking}</span> : null}
      </div>
    );
  }
  if (r.step === "ON_THE_WAY") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={r.late ? "red" : "slate"}>{r.late ? "En retard" : "En route"}</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {r.tracking ? <span className="font-mono">{r.tracking}</span> : r.supplierRef}
          {r.eta ? ` · ${day(r.eta)}` : ""}
        </span>
      </div>
    );
  }
  if (r.step === "PICK" && r.pair) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="amber">En rayon</Chip>
        <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{locationLabel(r.pair)}</span>
      </div>
    );
  }
  return <span className="text-xs text-slate-500 dark:text-slate-400">{r.note}</span>;
}

function ParcelCard({ parcel, busy, onClose, onRemove }: { parcel: Parcel; busy: boolean; onClose: () => void; onRemove: (e: PackEntry) => void }) {
  const note = parcel.entries.some((e) => e.box?.deliveryNote);
  return (
    <Card
      flush
      title={parcel.label}
      subtitle={`${parcel.channelLabel} · ${parcel.kind === "BOX" ? `${parcel.entries.length} ${parcel.entries.length > 1 ? "paires" : "paire"}` : `${parcel.entries.length} sur ${parcel.expected}`}`}
      actions={
        parcel.foreign ? (
          <Chip tone="amber" title="Ce carton est ouvert sur un autre poste : seul ce poste le ferme.">
            Poste {parcel.foreign.label}
          </Chip>
        ) : (
          <Btn variant="primary" disabled={busy} onClick={onClose}>
            Fermer le colis
          </Btn>
        )
      }
    >
      <ul>
        {parcel.entries.map((e) => (
          <li key={e.key} className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-2 last:border-0 dark:border-slate-800">
            <Article r={e.row} size={44} />
            <div className="flex shrink-0 items-center gap-2">
              {parcel.kind === "BOX" ? <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">{e.row.orderRef}</span> : null}
              <button type="button" disabled={busy} onClick={() => onRemove(e)} className="min-h-[36px] rounded-md px-2 text-xs text-slate-400 hover:text-red-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-red-400">
                Retirer
              </button>
            </div>
          </li>
        ))}
      </ul>
      {note ? <div className="border-t border-slate-100 px-4 py-2 text-xs font-semibold text-red-700 dark:border-slate-800 dark:text-red-400">Bon de livraison à mettre dans le carton.</div> : null}
    </Card>
  );
}

/** The packing desk: each scanned pair goes into its parcel; a closed parcel gets its label. */
export default function PackingPage() {
  const wh = useWarehouse();
  const board = useLoad<ShippingBoard>(() => whGet("shipping/board"), [], { intervalMs: 60_000 });
  const [tab, setTab] = useState<TabId>("here");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [entries, setEntriesState] = useState<PackEntry[]>([]);
  const entriesRef = useRef<PackEntry[]>([]);
  const loaded = useRef(false);

  const d = board.data?.available ? board.data : null;
  const rows = useMemo(() => d?.rows ?? [], [d]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // The open customer parcels stay on this desk (this browser) until they are closed.
  const setEntries = (next: PackEntry[]) => {
    entriesRef.current = next;
    setEntriesState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // the parcels are still on the screen
    }
  };
  // The open cartons are the shared packing session (the server's, seen by every station, with a copy in this
  // browser for when the server cannot be reached): this station's and the others', read before every scan.
  const packing = usePackingSession();
  const session = packing.snapshot.all;
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    try {
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]") as PackEntry[];
      if (Array.isArray(saved) && saved.length) {
        entriesRef.current = saved.filter((e) => e && e.key && e.parcel && e.row && !e.box);
        setEntriesState(entriesRef.current);
      }
    } catch {
      // nothing saved
    }
  }, []);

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

  /** Customer parcels of this desk (kept in this browser until closed). */
  const dropLocal = (keys: Set<string>) => {
    if (entriesRef.current.some((e) => keys.has(e.key))) setEntries(entriesRef.current.filter((e) => !keys.has(e.key)));
  };

  /** A pair taken out of its parcel by hand. A pair of another station's carton asks first: it is left open there. */
  const removeEntry = (e: PackEntry) => {
    if (!e.box) {
      dropLocal(new Set([e.key]));
      return;
    }
    const target = packing.store.getSnapshot().all.find((s) => sessionUnitKey(s) === e.key && Boolean(s.station) === Boolean(e.station));
    if (!target) return;
    if (target.station && !window.confirm(`Cette paire est dans le carton « ${target.boxLabel ?? "Autre adresse"} » du poste « ${target.stationLabel ?? target.station} ». La retirer de ce carton ?`)) return;
    void packing.store.remove([target]).then((r) => (r.ok ? undefined : flow.notify("warn", "Paire non retirée.", r.message)));
  };

  /** One customer order: the channel makes the label and its shipping record, the book notes it. */
  const closeOrder = async (parcel: Parcel) => {
    const keys = new Set(parcel.entries.map((e) => e.key));
    const result = await shipParcel(parcel.entries.map((e) => e.row));
    if (!result.ok && !result.alreadyDone) {
      flow.notify("error", `${parcel.label} : colis non fermé.`, result.message);
      return;
    }
    const marks = await Promise.all(
      parcel.entries.map((e) => markBook(e.row, "LABELLED", { outTracking: result.tracking, note: result.alreadyDone ? "Déjà expédiée côté canal, constaté à l'emballage." : "Étiquette créée à l'emballage." }))
    );
    dropLocal(keys);
    const unwritten = marks.find((m) => !m.ok);
    const detail = [result.message, result.print ? `${PRINTED[result.print.how]}${result.print.note ? ` ${result.print.note}` : ""}` : null, unwritten ? `Carnet non mis à jour : ${unwritten.error}` : null].filter(Boolean).join(" ");
    flow.notify(result.ok && !result.alreadyDone ? "ok" : "warn", `${parcel.label} · colis fermé`, detail);
    await board.reload();
  };

  /** One carton for a Galaxus warehouse: the scan screen's route makes the shipment and its three documents. */
  const closeCarton = async (parcel: Parcel) => {
    // This station's pairs of the carton, as the session holds them right now (no wait before the documents open).
    const inside = packing.store.getSnapshot().mine.filter((e) => sessionParcelKey(e) === parcel.key);
    if (!inside.length) {
      flow.notify("warn", `${parcel.label} : carton déjà fermé.`);
      return;
    }
    const result = await closeBox(inside.map(boxUnitOf));
    const sent = new Map<string, string | null>();
    for (const s of result.shipments) for (const id of s.orderDbIds) sent.set(id, s.tracking);
    const left = inside.filter((e) => sent.has(e.galaxusOrderDbId));
    const gone = boxEntriesOf(left, rowsRef.current);
    await Promise.all(gone.map((e) => markBook(e.row, "LABELLED", { outTracking: sent.get(e.box!.orderDbId) ?? null, note: `Carton ${parcel.label} fermé à l'emballage.` })));
    // The shipment is made: the pairs that left are free of every open carton (on the server, for every station).
    await packing.store.close(left, left[0]?.boxKey);
    if (result.ok) flow.notify("ok", `${parcel.label} · carton fermé`, `${gone.length} ${gone.length > 1 ? "paires" : "paire"}. ${result.message}`);
    else flow.notify("error", `${parcel.label} : carton non fermé.`, result.message);
    await board.reload();
  };

  const flow = useScanFlow(async (code) => {
    const scan = await whGet<ShippingScan>("shipping/scan", { code });
    // Every open carton of every station, read now: a pair another station holds is refused here and by the server.
    const cartons = (await packing.store.refresh()).all;
    const taken = new Set([...entriesRef.current.map((e) => e.key), ...cartons.map(sessionUnitKey)]);
    const pairs = new Set([...entriesRef.current.map((e) => e.unitId), ...cartons.map((e) => e.warehouseUnitId)].filter((id): id is string => Boolean(id)));
    const choice = chooseRow(scan, taken, pairs);
    if (!choice.ok) {
      flow.notify(choice.tone, choice.message);
      return;
    }
    // An order this screen has not read yet: the list is read again before its parcel is judged whole.
    let known = rowsRef.current;
    if (!known.some((r) => r.key === choice.row.key)) {
      const fresh = await whGet<ShippingBoard>("shipping/board");
      board.setData(fresh);
      known = fresh.available ? fresh.rows : [];
    }
    const at = new Date().toISOString();
    let entry: PackEntry;
    let boxed: ScanSessionEntry | null = null;
    if (choice.row.channel === BOX_CHANNEL) {
      const scanCode = scan.kind === "PAIR" ? choice.row.gtin : code;
      if (!scanCode) {
        flow.notify("error", "Ligne sans code-barres.", choice.row.orderRef);
        return;
      }
      // Two rounds at most: when another station took the unit the route chose meanwhile, the session is read again
      // and the route is asked once more (it then gives the next unit).
      let session = cartons;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const answer = await addToBox(scanCode, session, choice.unitId);
        if (!answer.ok) {
          flow.notify("error", boxRejectWords(answer.reason));
          return;
        }
        // Exact pair: the route picks the oldest order of the model by itself. If that unit is served by a pair of
        // the shelves, a product barcode or a parcel number may not take it: only that pair's own label does.
        if (shelfPairNeedsLabel(known.find((r) => r.key === sessionUnitKey(answer.entry)), choice.unitId)) {
          flow.notify("warn", SHELF_PAIR_NEEDS_LABEL);
          return;
        }
        // The route serves the oldest order of the model: the row shown is the one it chose. The label as scanned
        // is kept with the pair: it can be in one open carton only, on any station.
        const candidate = choice.unitId ? { ...answer.entry, labelCode: code.trim() } : answer.entry;
        // The pair is claimed on the server first: it refuses a pair that any open carton, here or on another
        // station, already holds (same unit of the line, same shelf pair, same label), and says which one.
        const claimed = await packing.store.add(candidate);
        if (claimed.ok) {
          boxed = claimed.entry;
          break;
        }
        if (claimed.reason === "CONFLICT" && claimed.conflict.kind === "LINE_UNIT" && attempt === 0) {
          session = (await packing.store.refresh()).all;
          continue;
        }
        flow.notify("warn", claimed.message);
        return;
      }
      if (!boxed) return;
      [entry] = boxEntriesOf([boxed], known);
    } else {
      entry = { key: choice.row.key, parcel: orderParcelKey(choice.row), parcelLabel: choice.row.orderRef, at, row: choice.row, unitId: choice.unitId, box: null };
    }
    // The shelf pair in hand is reserved for the line it leaves for (and freed from another line the carton did not choose).
    const reserved = Boolean(entry.unitId && entry.row.pair?.allocationId && entry.row.pair.unitId === entry.unitId);
    if (entry.unitId && linked && !reserved) {
      try {
        const elsewhere = choice.row.pair?.unitId === entry.unitId ? choice.row.pair.allocationId : null;
        if (elsewhere) await whGesture(`sales/allocations/${elsewhere}/release`, { opKey: newOpKey("al"), reason: "Paire mise dans le carton d'une commande plus ancienne" });
        await whGesture("shipping/reserve", { opKey: newOpKey("em"), unitId: entry.unitId, channel: entry.row.channel, lineRef: entry.row.lineRef });
      } catch (err) {
        // Not reserved: the pair goes back out of the carton, so no other station finds it held by a carton that never was.
        if (boxed) await packing.store.remove([boxed]);
        flow.notify("error", "Paire non réservée.", errorMessage(err));
        return;
      }
    }
    if (!boxed) setEntries([...entriesRef.current, entry]);
    const inCartons = packing.store.getSnapshot().all;
    const parcel = parcelsOf([...entriesRef.current, ...boxEntriesOf(inCartons, known)], known).find((p) => p.key === entry.parcel);
    // A whole order closes by itself, as on the scan screen; a carton and a partial order wait for the person.
    if (parcel && parcel.kind === "ORDER" && parcel.complete) {
      await closeOrder(parcel);
      return;
    }
    // Only a pair of the stock is "packed" in the book: a pair bought for the order keeps its purchase state until the label.
    if ((entry.unitId && linked) || isPicked(entry.row)) void markBook(entry.row, "PACKED", { note: `Mise en colis (${entry.parcelLabel}).` });
    flow.notify("ok", entry.parcelLabel, parcel && parcel.kind === "ORDER" ? `${headOf(entry.row)} · ${parcel.entries.length} sur ${parcel.expected}` : headOf(entry.row));
  });

  // An order closed or cancelled elsewhere leaves its open parcel.
  useEffect(() => {
    if (!d || d.warnings.length) return;
    const open = new Set(rows.map((r) => r.key));
    const kept = entriesRef.current.filter((e) => open.has(e.key));
    if (kept.length !== entriesRef.current.length) setEntries(kept);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, rows]);

  const inParcels = useMemo(() => [...entries, ...boxEntriesOf(session, rows)], [entries, session, rows]);
  const parcels = useMemo(() => parcelsOf(inParcels, rows), [inParcels, rows]);
  const inParcel = useMemo(() => new Set(inParcels.map((e) => e.key)), [inParcels]);

  const lists = useMemo(() => {
    const q = search.trim().toLowerCase();
    const match = (r: ShippingRow) => !q || [r.orderRef, r.channelOrderId, r.productName, r.sizeLabel, r.gtin, r.sku, r.customerName, r.tracking, r.supplierRef].some((v) => String(v ?? "").toLowerCase().includes(q));
    const open = rows.filter((r) => !inParcel.has(r.key) && match(r));
    const byTab: Record<TabId, ShippingRow[]> = {
      here: open.filter(isHere),
      coming: open.filter((r) => r.step === "ON_THE_WAY"),
      other: open.filter((r) => r.step === "OTHER_STOCK"),
    };
    return byTab;
  }, [rows, inParcel, search]);
  const list = lists[tab];

  if (!board.data) return board.error ? <ErrorNote error={board.error} onRetry={() => void board.reload()} /> : <Loading label="Lecture des commandes…" />;

  const busy = flow.busy || wh.readOnly;

  return (
    <>
      <PageHeader title="Emballage" />

      <div className="mb-4 space-y-3">
        <ScanInput prompt="Scanner une paire" busy={flow.busy} disabled={wh.readOnly} onScan={flow.submit} />
        <FeedbackBanner feedback={flow.feedback} />
        {!packing.snapshot.shared ? (
          <Notice tone="amber">Cartons ouverts : serveur injoignable ou non installé. Ce poste travaille seul (cartons gardés dans ce navigateur, renvoyés au retour du serveur).</Notice>
        ) : null}
        {packing.snapshot.notice ? (
          <Notice tone="red" className="flex items-start justify-between gap-2">
            <span>{packing.snapshot.notice}</span>
            <Btn size="sm" onClick={() => packing.store.dismissNotice()}>
              OK
            </Btn>
          </Notice>
        ) : null}
        {!board.data.available ? <Notice tone="amber">{board.data.reason}</Notice> : null}
        {d?.warnings.map((w) => (
          <Notice key={w} tone="red">
            {w}
          </Notice>
        ))}
      </div>

      {parcels.length ? (
        <div className="mb-4 grid gap-3 lg:grid-cols-2">
          {parcels.map((p) => (
            <ParcelCard
              key={p.key}
              parcel={p}
              busy={busy}
              onClose={() => void flow.run(() => (p.kind === "BOX" ? closeCarton(p) : closeOrder(p)))}
              onRemove={removeEntry}
            />
          ))}
        </div>
      ) : null}

      {d ? (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex-1">
              <Tabs<TabId>
                value={tab}
                onChange={(id) => {
                  setTab(id);
                  setShown(PAGE);
                }}
                tabs={[
                  { id: "here", label: "À emballer", count: lists.here.length, tone: "amber" },
                  { id: "coming", label: "En route", count: lists.coming.length },
                  { id: "other", label: "Autre source", count: lists.other.length },
                ]}
              />
            </div>
            <input
              className={inputCls + " w-56"}
              placeholder="Chercher"
              aria-label="Chercher dans la liste"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setShown(PAGE);
              }}
            />
          </div>
          <Card flush className="mt-3">
            {list.length === 0 ? (
              <EmptyState title={tab === "here" ? "Rien à emballer" : "Aucune paire"} />
            ) : (
              <div className="overflow-x-auto">
                <table className={tableCls}>
                  <thead className={theadCls}>
                    <tr>
                      <Th>Article</Th>
                      <Th>Commande</Th>
                      <Th>Paire</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.slice(0, shown).map((r) => (
                      <tr key={r.key} className={rowCls}>
                        <Td>
                          <Article r={r} />
                        </Td>
                        <Td>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-100">{r.orderRef}</span>
                            <Chip>{r.channelLabel}</Chip>
                            {r.express ? <Chip tone="amber">Express</Chip> : null}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">{[r.customerName, r.countryCode].filter(Boolean).join(" · ")}</div>
                        </Td>
                        <Td>
                          <Where r={r} />
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {list.length > shown ? (
              <div className="border-t border-slate-200 px-4 py-3 text-center dark:border-slate-800">
                <Btn onClick={() => setShown((v) => v + PAGE)}>Afficher la suite</Btn>
              </div>
            ) : null}
          </Card>
        </>
      ) : null}
    </>
  );
}
