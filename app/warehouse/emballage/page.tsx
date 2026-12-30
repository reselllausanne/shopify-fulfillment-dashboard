"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { planScan, type ScanAction } from "@/app/lib/scanEngine/plan";
import type { DirectShipSelection, ScanResult, SuggestItem } from "@/app/lib/scanEngine/types";
import { shopifyScanIdempotencyKey } from "@/app/lib/scanEngine/units";
import { useLaneSession, usePackingSession } from "@/app/lib/usePackingSession";
import { looksLikeManualQuery, shouldAllowScanAutoActions } from "@/app/scan/scanInputGuards";
import { classifyScan } from "@/lib/warehouse/codes";
import type { SearchHit, ShippingBoard, ShippingBoardAnswer, ShippingRow, ShippingScan } from "@/lib/warehouse/shipping";
import { errorMessage, newOpKey, whGesture, whGet, whPost } from "../_lib/api";
import { shortRefOf } from "../_lib/format";
import { surplusVerdict } from "../_lib/surplus";
import { surplusWords } from "@/lib/warehouse/surplus";
import { SurplusCard, type SurplusTrue } from "../_components/SurplusCard";
import { markBook } from "../_lib/book";
import { setAutoPrintKinds } from "../_lib/autoPrint";
import { useWarehouse } from "../_lib/context";
import { useLoad } from "../_lib/hooks";
import { FeedbackBanner, ScanInput, beep, cleanScan, useScanFlow } from "../_components/scan";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, ShadowBadge, Tabs, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";
import { isPicked } from "../prelevement/pick";
import { boxPieceFor, isGtinCode, rowForTarget, sameId, sameTracking, siblingForCode, siblingsOf, type Sibling } from "./desk";
import { whFetch } from "./origin";
import { SHARED_BOX_CODE_WORDS, isSharedBoxCode } from "@/lib/sharedBoxCodes";
import { warmQz } from "@/app/lib/printStationClient";
import { loadA4Printer } from "./print";
import {
  BOX_CHANNEL,
  SHELF_PAIR_NEEDS_LABEL,
  boxEntriesOf,
  boxRejectWords,
  boxUnitOf,
  chooseRow,
  isBoxPiece,
  isHere,
  isShelfPair,
  leavesInAPost,
  openParcelOf,
  orderEntriesOf,
  orderLane,
  orderParcelKey,
  packedPairs,
  parcelsOf,
  routeLineTakesPair,
  sameGtin,
  sessionParcelKey,
  sessionUnitKey,
  shelfPairNeedsLabel,
  withPackedPairs,
  type OrderEntry,
  type PackEntry,
  type Parcel,
  type ScanSessionEntry,
} from "./pack";
import { explainNothing, oldestGalaxusTarget, orderRef, type Explanation } from "./explain";
import { parcelIndex, printTurns, rowOfParcel, slots, type Turn } from "./line";
import { haystackOf, isQuickQuery, matchRank, rowMatches, searchTokens } from "./search";
import { normalizeAwb } from "@/app/scan/awbCodes";
import { Article, carrierOf, EmptyBox, ExplainCard, OrderPairsDialog, MissedList, ParcelCard, PendingDocs, PrintSetup, SendingList, ShippedList, Where, type OrderPairsRequest, type ShippedItem } from "./parts";
import { addToBox, closeBox, decathlonReprint, decathlonShip, fulfillShopify, galaxusDirectLabel, reprint, returnToHome, shipParcel, warehouseShipmentLabel, type ParcelCode, type ShipResult } from "./ship";

/**
 * The packing desk works like /scan (the same engine: /api/scan-awb and every fallback it has, the same channel
 * routes, the same carton session), with what the table needs on top:
 *   - our own pair label (exact pair, reservation) for the pairs of the shelves;
 *   - one parcel per order: a multi-pair order fills its parcel pair by pair, shows where its other pairs are, and
 *     leaves whole, or partially when the person decides (only the units in the parcel are sent to the channel);
 *   - every open order at hand, with its photo, searchable (a SKU or a style code typed in the scan bar too);
 *   - the last parcels of this desk, with a reprint button;
 *   - parcels scanned one after the other: the book already says which order a parcel number belongs to, so the scan
 *     is answered at once and the label is made and printed behind, in scan order (see line.ts).
 * Every channel call carries the warehouse marker; a « shadow » answer leaves the parcel unshipped.
 */

type TabId = "here" | "shelf" | "coming" | "other" | "all";
const PAGE = 100;
/** The Galaxus warehouse cartons always shown, as on /scan. */
const DEFAULT_BOXES = [
  { key: "wohlen", label: "Wohlen" },
  { key: "buelach", label: "Bülach" },
];

/** Label requests at the same time. */
const LABELS_AT_ONCE = 3;
/** A pair whose label just came out stays « taken » until the list forgets it, this long at most. */
const GONE_MS = 5 * 60_000;

/** A scan waiting for the ones before it. TAKEN: the open window treated it. LATER: the window did not know it. */
type LineItem = { code: string; turn: Turn; state: "WAITING" | "TAKEN" | "LATER" };

/** A pair whose label is being made. */
type Sending = { row: ShippingRow; code: string | null; settled: Promise<void> };

const headOf = (r: ShippingRow) => `${r.productName}${r.sizeLabel ? ` ${r.sizeLabel}` : ""}`;
const SHIPPED_KEY = "resell.emballage.shipped.v1";
const loadShipped = (): ShippedItem[] => {
  try {
    return JSON.parse(window.localStorage.getItem(SHIPPED_KEY) ?? "[]") as ShippedItem[];
  } catch {
    return [];
  }
};

/** The packing desk: each scanned pair goes into its parcel; a closed parcel gets its label. */
export default function PackingPage() {
  const wh = useWarehouse();
  // QZ connected and printers read before the first label, not during it.
  useEffect(() => {
    void warmQz({ a4Printer: loadA4Printer() });
  }, []);
  // Shipping labels and delivery notes go straight to this station's printers once its routes are set.
  useEffect(() => {
    setAutoPrintKinds(wh.stationValid ? wh.config?.stationPrintKinds : []);
  }, [wh.config, wh.stationValid]);
  // « Mode à blanc » (WAREHOUSE_SHIP_LIVE off): the channel routes answer without shipping anything.
  const shipLive = wh.config?.flags.shipLive === true;
  /** Parcels closed « à blanc »: kept open here with their banner, never marked as labelled in the book. */
  const [simulated, setSimulated] = useState<Record<string, string>>({});
  // The list is asked with the version this screen shows: unchanged, the server answers in a few bytes and the
  // screen keeps what it has (no re-render). The server builds it once for every station (see boardCache).
  const boardRef = useRef<ShippingBoard | null>(null);
  const readBoard = async (): Promise<ShippingBoard> => {
    const prev = boardRef.current;
    const v = prev?.available ? prev.version : undefined;
    const answer = await whGet<ShippingBoardAnswer>("shipping/board", v ? { v } : undefined);
    const next = "unchanged" in answer && prev ? prev : (answer as ShippingBoard);
    boardRef.current = next;
    return next;
  };
  const board = useLoad<ShippingBoard>(readBoard, [], { intervalMs: 60_000 });
  const [tab, setTab] = useState<TabId>("here");
  const [search, setSearch] = useState("");
  /** What is being typed in the scan bar, once the typing pauses: the open orders that match show right under it. */
  const [typed, setTyped] = useState("");
  const typedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onTyping = (v: string) => {
    if (typedTimer.current) clearTimeout(typedTimer.current);
    // A scanner types a whole code in a few milliseconds then Enter: the pause keeps its codes from flashing results.
    typedTimer.current = setTimeout(() => setTyped(v), v ? 120 : 0);
  };
  const [clearScan, setClearScan] = useState(0);
  /** A product barcode nothing answers to: the person says which pair it is, the app remembers it. */
  const [unknownCode, setUnknownCode] = useState<string | null>(null);
  /** A pair in hand no order wants (cancelled, double buy, no order): the card that puts it in stock. One per scan. */
  const [surplus, setSurplus] = useState<{ code: string; verdict: SurplusTrue; seq: number } | null>(null);
  const surplusSeq = useRef(0);
  /** An order with several open pairs: which ones leave in this parcel (null = wait for the others). */
  const [pairsRequest, setPairsRequest] = useState<OrderPairsRequest | null>(null);
  const pairsResolve = useRef<((keys: string[] | null) => void) | null>(null);
  const pairsRef = useRef<OrderPairsRequest | null>(null);
  /** The window as the scans see it (at once) and as the screen shows it. */
  const showPairs = (req: OrderPairsRequest | null) => {
    pairsRef.current = req;
    setPairsRequest(req);
  };
  const askPairs = (req: OrderPairsRequest) =>
    new Promise<string[] | null>((resolve) => {
      pairsResolve.current = resolve;
      showPairs(req);
    });
  const answerPairs = (keys: string[] | null) => {
    showPairs(null);
    pairsResolve.current?.(keys);
    pairsResolve.current = null;
  };
  /** What the window says of its last scan, and whether one is being looked up. */
  const [pairsSaid, setPairsSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [pairsBusy, setPairsBusy] = useState(false);
  const [shown, setShown] = useState(PAGE);
  /** « Express A-Post » ticked or unticked by the person, by order parcel key (else leavesInAPost decides): read when the parcel ships. */
  const [expressChoice, setExpressChoice] = useState<ReadonlyMap<string, boolean>>(new Map());
  const expressRef = useRef(expressChoice);
  expressRef.current = expressChoice;
  const toggleExpress = (key: string, on: boolean) => setExpressChoice((prev) => new Map(prev).set(key, on));
  const inAPost = (r: ShippingRow, unitId: string | null = null): boolean => expressRef.current.get(orderParcelKey(r)) ?? leavesInAPost(r, unitId);
  /** The parcels closed at this desk, kept in this browser (reprint after a reload too). */
  const [shipped, setShipped] = useState<ShippedItem[]>([]);
  useEffect(() => setShipped(loadShipped()), []);
  const [suggestions, setSuggestions] = useState<SuggestItem[]>([]);
  /** Orders of a typed search in the order book, shipped or not (what happened to them). */
  const [history, setHistory] = useState<SearchHit[]>([]);
  /** Why the last scan made nothing leave. */
  const [why, setWhy] = useState<{ explanation: Explanation; scan: ScanResult | null } | null>(null);
  const [printSetup, setPrintSetup] = useState(false);

  const d = board.data?.available ? board.data : null;
  // The open cartons and customer parcels are the shared packing session (the server's, seen by every station,
  // with a copy in this browser for when the server cannot be reached): this station's and the others', read
  // before every scan. BOX: the Galaxus warehouse cartons. ORDER: the parcel of one customer order.
  const packing = usePackingSession();
  const orders = useLaneSession(orderLane);
  const session = packing.snapshot.all;
  const entries = useMemo(() => orderEntriesOf(orders.snapshot.all), [orders.snapshot.all]);
  /** The open lines, each piece with the pair that really lies in its parcel. */
  const rows = useMemo(() => withPackedPairs(d?.rows ?? [], packedPairs(orders.snapshot.all, session)), [d, orders.snapshot.all, session]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const packedNow = (list: ShippingRow[]) => withPackedPairs(list, packedPairs(orders.store.getSnapshot().all, packing.store.getSnapshot().all));
  const shared = packing.snapshot.shared && orders.snapshot.shared;
  const notices = [packing.snapshot.notice, orders.snapshot.notice].filter((n): n is string => Boolean(n));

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

  const remember = (item: Omit<ShippedItem, "key" | "at">) =>
    setShipped((list) => {
      const next = [{ ...item, key: `${Date.now()}-${list.length}`, at: Date.now() }, ...list].slice(0, 30);
      try {
        window.localStorage.setItem(SHIPPED_KEY, JSON.stringify(next));
      } catch {
        // labels too heavy for the storage: the newest ones only
        try {
          window.localStorage.setItem(SHIPPED_KEY, JSON.stringify(next.slice(0, 8)));
        } catch {
          // kept in this page only
        }
      }
      return next;
    });

  /** Only a pair of the stock is "packed" in the book: a pair bought for the order keeps its purchase state until the label. */
  const isBooked = (e: PackEntry) => Boolean(e.unitId && linked) || isPicked(e.row);
  /** Out of its parcel, nothing sent: the book has the pair in hand again. */
  const markOut = (list: PackEntry[]) => {
    for (const e of list) if (isBooked(e)) void markBook(e.row, "PICKED", { note: `Retirée du colis (${e.parcelLabel}).` });
  };

  /** A pair taken out of its parcel by hand. A pair of another station's carton or parcel asks first: it is left open there. */
  const removeEntry = (e: PackEntry) => {
    const failed = (r: { ok: boolean; message?: string }) => (r.ok ? markOut([e]) : flow.notify("warn", "Paire non retirée.", r.message));
    if (!e.box) {
      const mine = orders.store.getSnapshot().all.find((o) => o.key === e.key && Boolean(o.station) === Boolean(e.station));
      if (!mine) return;
      if (mine.station && !window.confirm(`Cette paire est dans le colis de la commande ${mine.parcelLabel} du poste « ${mine.stationLabel ?? mine.station} ». La retirer de ce colis ?`)) return;
      void orders.store.remove([mine]).then(failed);
      return;
    }
    const target = packing.store.getSnapshot().all.find((s) => sessionUnitKey(s) === e.key && Boolean(s.station) === Boolean(e.station));
    if (!target) return;
    if (target.station && !window.confirm(`Cette paire est dans le carton « ${target.boxLabel ?? "Autre adresse"} » du poste « ${target.stationLabel ?? target.station} ». La retirer de ce carton ?`)) return;
    void packing.store.remove([target]).then(failed);
  };

  /** A shipment made outside the parcels (as /scan does it): told and kept for a reprint. */
  const report = (label: string, r: ShipResult) => {
    if (r.shadow) {
      flow.notify("warn", `${label} · À blanc — rien n'est parti`, r.message);
      remember({ label, message: r.message, tone: "warn", tracking: null, shadow: true, reprint: null });
      return;
    }
    const detail = [r.message, r.printed].filter(Boolean).join(" ");
    flow.notify(r.ok && !r.alreadyDone ? "ok" : r.ok ? "warn" : "error", r.ok ? label : `${label} : rien n'est parti.`, detail);
    if (r.ok) remember({ label, message: detail, tone: r.alreadyDone ? "warn" : "ok", tracking: r.tracking, shadow: false, reprint: r.reprint });
  };

  // ── Labels made behind the scans ──
  const turns = useRef(printTurns()).current;
  const labels = useRef(slots(LABELS_AT_ONCE)).current;
  /** The print turn of the scan being treated, until its parcel takes it. */
  const scanTurn = useRef<Turn | null>(null);
  const takeTurn = (): Turn => {
    const t = scanTurn.current;
    scanTurn.current = null;
    return t ?? turns.take();
  };
  const sending = useRef(new Map<string, Sending>());
  const [sendingRows, setSendingRows] = useState<ShippingRow[]>([]);
  const gone = useRef(new Map<string, number>());
  /** Pairs whose label is being made or just came out: never sent a second time, whatever the list still shows. */
  const isAway = (key: string): boolean => sending.current.has(key) || Date.now() - (gone.current.get(key) ?? 0) < GONE_MS;
  const awayKeys = (): string[] => [...sending.current.keys(), ...gone.current.keys()].filter(isAway);
  // Closing the page while labels are being made would lose their print.
  useEffect(() => {
    if (!sendingRows.length) return;
    const hold = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", hold);
    return () => window.removeEventListener("beforeunload", hold);
  }, [sendingRows.length]);

  /**
   * One pair, alone in its order: said OK now, its label made and printed behind while the next parcels are scanned.
   * A refusal comes back in red with its sound, and the pair can be scanned again.
   */
  const sendBehind = (parcel: Parcel, code: string | null, turn: Turn) => {
    const [{ row, key }] = parcel.entries;
    const settled = closeOrder(parcel, turn, true)
      .then((left) => {
        if (left) gone.current.set(key, Date.now());
      })
      .catch((err) => flow.notify("error", `${parcel.label} : résultat inconnu, vérifier la commande avant de rescanner.`, errorMessage(err)))
      .finally(() => {
        sending.current.delete(key);
        setSendingRows([...sending.current.values()].map((s) => s.row));
        // The list is read again once, when the last label is out.
        if (!sending.current.size) void reload.current();
      });
    sending.current.set(key, { row, code, settled });
    setSendingRows([...sending.current.values()].map((s) => s.row));
    flow.notify("ok", parcel.label, headOf(row));
  };

  /**
   * One customer order: the channel makes the label and its shipping record, the book notes it. true: it left.
   * `behind`: made while other parcels are scanned, so only what needs the person is said.
   */
  const closeOrder = async (parcel: Parcel, turn?: Turn, behind = false): Promise<boolean> => {
    const keys = new Set(parcel.entries.map((e) => e.key));
    await confirmed(parcel.entries.map((e) => e.unitId));
    // This station's pairs of the parcel, as the session holds them right now.
    const inside = orders.store.getSnapshot().mine.filter((e) => keys.has(e.key));
    const codes: ParcelCode[] = parcel.entries.filter((e) => e.scanCode && e.via && e.via !== "LABEL").map((e) => ({ key: e.key, lineRef: e.row.lineRef, code: e.scanCode!, via: e.via as ParcelCode["via"] }));
    const express = parcel.entries.some((e) => inAPost(e.row, e.unitId));
    // The label is asked for now (a few at a time) and printed in its turn: labels come out in the order of the scans.
    const print = turn ?? takeTurn();
    let result: ShipResult;
    try {
      result = await labels.run((release) =>
        shipParcel(
          parcel.entries.map((e) => e.row),
          codes,
          { express, gate: { ready: () => (release(), print.mine()), labelOut: print.done } }
        )
      );
    } finally {
      print.done();
    }
    if (result.shadow) {
      setSimulated((m) => ({ ...m, [parcel.key]: result.message }));
      flow.notify("warn", `${parcel.label} · À blanc — rien n'est parti`, result.message);
      remember({ label: parcel.label, message: result.message, tone: "warn", tracking: null, shadow: true, reprint: null });
      return false;
    }
    // Nothing left: the pairs leave the parcel, so the next scan of the same pair tries again instead of
    // « Cette paire est déjà dans un colis » (2026-12-15, #8045 stuck after a refusal).
    if (result.needsUnitSelection) {
      await orders.store.remove(inside);
      flow.notify("error", `${parcel.label} : Shopify demande le choix des articles.`, result.message);
      return false;
    }
    if (!result.ok && !result.alreadyDone) {
      await orders.store.remove(inside);
      flow.notify("error", `${parcel.label} : rien n'est parti.`, result.message);
      return false;
    }
    const marks = await Promise.all(
      parcel.entries.map((e) => markBook(e.row, "LABELLED", { outTracking: result.tracking, note: result.alreadyDone ? "Déjà expédiée côté canal, constaté à l'emballage." : "Étiquette créée à l'emballage." }))
    );
    // The channel has the shipment: the pairs are free of every open parcel (on the server, for every station).
    await orders.store.close(inside);
    setSimulated(({ [parcel.key]: _gone, ...rest }) => rest);
    const unwritten = marks.find((m) => !m.ok);
    const detail = [result.message, result.printed, unwritten ? `Carnet non mis à jour : ${unwritten.error}` : null].filter(Boolean).join(" ");
    const fine = result.ok && !result.alreadyDone;
    if (!behind || !fine || unwritten) flow.notify(fine && !unwritten ? "ok" : "warn", `${parcel.label} · colis fermé`, detail);
    remember({ label: parcel.label, message: detail, tone: result.ok && !result.alreadyDone ? "ok" : "warn", tracking: result.tracking, shadow: false, reprint: result.reprint });
    // Not waited for: the next scan does not depend on it.
    if (!behind) void board.reload();
    return true;
  };

  /** One carton for a Galaxus warehouse: the scan screen's route makes the shipment and its three documents. */
  const closeCarton = async (parcel: Parcel) => {
    await confirmed(parcel.entries.map((e) => e.unitId));
    // This station's pairs of the carton, as the session holds them right now (no wait before the documents open).
    const inside = packing.store.getSnapshot().mine.filter((e) => sessionParcelKey(e) === parcel.key);
    if (!inside.length) {
      flow.notify("warn", `${parcel.label} : carton déjà fermé.`);
      return;
    }
    const result = await closeBox(inside.map(boxUnitOf));
    if (result.shadow) {
      setSimulated((m) => ({ ...m, [parcel.key]: result.message }));
      flow.notify("warn", `${parcel.label} · À blanc — rien n'est parti`, result.message);
      remember({ label: `Carton ${parcel.label}`, message: result.message, tone: "warn", tracking: null, shadow: true, reprint: null });
      return;
    }
    const sent = new Map<string, string | null>();
    for (const s of result.shipments) for (const id of s.orderDbIds) sent.set(id, s.tracking);
    const left = inside.filter((e) => sent.has(e.galaxusOrderDbId));
    const gone = boxEntriesOf(left, rowsRef.current);
    await Promise.all(gone.map((e) => markBook(e.row, "LABELLED", { outTracking: sent.get(e.box!.orderDbId) ?? null, note: `Carton ${parcel.label} fermé à l'emballage.` })));
    // The shipment is made: the pairs that left are free of every open carton (on the server, for every station).
    await packing.store.close(left, left[0]?.boxKey);
    const words = [result.message, result.printed].filter(Boolean).join(" ");
    if (result.ok) {
      flow.notify("ok", `${parcel.label} · carton fermé`, `${gone.length} ${gone.length > 1 ? "paires" : "paire"}. ${words}`);
      remember({ label: `Carton ${parcel.label}`, message: `${gone.length} paire(s). ${words}`, tone: "ok", tracking: result.shipments[0]?.tracking ?? null, shadow: false, reprint: result.documents.length ? { kind: "URLS", docs: result.documents } : null });
    } else flow.notify("error", `${parcel.label} : carton non fermé.`, words);
    void board.reload();
  };

  /** The board, read again only when it does not know this unit yet (by version: unchanged costs a few bytes). */
  const knownRows = async (key: string): Promise<ShippingRow[]> => {
    if (rowsRef.current.some((r) => r.key === key)) return packedNow(rowsRef.current);
    const fresh = await readBoard();
    board.setData(fresh);
    return fresh.available ? packedNow(fresh.rows) : [];
  };
  /** The board read again (a line /scan named that this screen does not list yet). */
  const rereadRows = async (): Promise<ShippingRow[]> => {
    const fresh = await readBoard();
    board.setData(fresh);
    return fresh.available ? packedNow(fresh.rows) : [];
  };

  /** Every unit already in an open parcel or carton, of every station, read now. */
  const takenNow = async () => {
    const [boxes, parcels] = await Promise.all([packing.store.refresh(), orders.store.refresh()]);
    return {
      cartons: boxes.all,
      // Another station's order parcel holds nothing: a pair not sent is free to be scanned here (the parcel comes over).
      taken: new Set([...parcels.all.filter((e) => !e.station).map((e) => e.key), ...boxes.all.map(sessionUnitKey), ...awayKeys()]),
      pairs: new Set([...parcels.all.filter((e) => !e.station).map((e) => e.unitId), ...boxes.all.map((e) => e.warehouseUnitId)].filter((id): id is string => Boolean(id))),
    };
  };

  /**
   * A pair enters its Galaxus warehouse carton: reserved line first, otherwise oldest matching order.
   * `quiet`: another channel already took the scan, only a real packing conflict is told (as /scan).
   */
  const boxRefusal = useRef<string | null>(null);
  const packBox = async (scanCode: string, unitId: string | null, labelCode: string | null, quiet = false, cartons?: ScanSessionEntry[], target: ShippingRow | null = null): Promise<{ entry: PackEntry; boxed: ScanSessionEntry; known: ShippingRow[] } | null> => {
    let known = rowsRef.current;
    boxRefusal.current = null;
    // Two rounds at most: when another station took the unit the route chose meanwhile, the session is read again
    // and the route is asked once more (it then gives the next unit).
    // The open cartons, read now (or just read by the caller: not read twice for one scan).
    let current = cartons ?? (await packing.store.refresh()).all;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const answer = await addToBox(scanCode, current, unitId, target);
      if (!answer.ok) {
        boxRefusal.current = answer.reason;
        if (!quiet || /already|assigned|packed|remaining/i.test(answer.reason)) flow.notify(quiet ? "warn" : "error", boxRejectWords(answer.reason));
        return null;
      }
      const unitKey = sessionUnitKey(answer.entry);
      // The pieces of one line are interchangeable: only another line is a mismatch.
      if (target && !(answer.entry.lineId === target.lineRef)) {
        flow.notify("error", "Le carton ne correspond pas à la réservation de cette paire.");
        return null;
      }
      if (!known.some((r) => r.key === unitKey)) known = await knownRows(unitKey);
      // If the routed unit is served by a pair of
      // the shelves, a product barcode or a parcel number may not take it: only that pair's own label does.
      const routed = known.find((r) => r.key === unitKey);
      if (shelfPairNeedsLabel(routed, unitId)) {
        flow.notify("warn", SHELF_PAIR_NEEDS_LABEL);
        return null;
      }
      // A piece of a stock box (no label of its own): the one the board named leaves the stock with the carton.
      const inHand = unitId ?? (routed && isBoxPiece(routed) ? routed.pair!.unitId : null);
      // Exact pair: a pair is accepted only for the line it was chosen for. If the route picked another line, the
      // pair in hand is refused (and not reserved in its place): the sold pair must stay the chosen one.
      const takes = routeLineTakesPair(routed, inHand);
      if (!takes.ok) {
        flow.notify("error", takes.message);
        return null;
      }
      // The label as scanned is kept with the pair: it can be in one open carton only, on any station.
      const candidate = { ...answer.entry, ...(inHand ? { warehouseUnitId: inHand } : {}), ...(unitId && labelCode ? { labelCode } : {}) };
      // The pair is claimed on the server first: it refuses a pair that any open carton, here or on another
      // station, already holds (same unit of the line, same shelf pair, same label), and says which one.
      const claimed = await packing.store.add(candidate);
      if (claimed.ok) {
        const [entry] = boxEntriesOf([claimed.entry], known);
        return { entry: { ...entry, scanCode, via: unitId ? "LABEL" : isGtinCode(scanCode) ? "GTIN" : "AWB" }, boxed: claimed.entry, known };
      }
      if (claimed.reason === "CONFLICT" && claimed.conflict.kind === "LINE_UNIT" && attempt === 0) {
        current = (await packing.store.refresh()).all;
        continue;
      }
      flow.notify("warn", claimed.message);
      return null;
    }
    return null;
  };

  /** A pair enters the parcel of its customer order (one parcel per order, open on one station). */
  const intoOrderParcel = async (
    row: ShippingRow,
    unitId: string | null,
    scanCode: string | null,
    via: PackEntry["via"],
    tell: (message: string) => void = (m) => flow.notify("warn", m)
  ): Promise<{ entry: PackEntry; parceled: OrderEntry } | null> => {
    const wanted: OrderEntry = { key: row.key, parcel: orderParcelKey(row), parcelLabel: row.orderRef, at: new Date().toISOString(), row, unitId, box: null, scanCode, via };
    // The pair is claimed on the server first: it refuses a pair that any open parcel already holds, and an order
    // whose parcel is open on another station (one parcel, one station), and says which one.
    const claimed = await orders.store.add(wanted);
    if (!claimed.ok) {
      tell(claimed.message);
      return null;
    }
    const [entry] = orderEntriesOf([claimed.entry]);
    return { entry, parceled: claimed.entry };
  };

  /** Pairs whose line already held them: the server notes that a person took them while the next pair is scanned. */
  const confirming = useRef(new Map<string, Promise<unknown>>());
  const confirmed = (pairs: readonly (string | null)[]) => Promise.all(pairs.map((id) => (id ? confirming.current.get(id) : null)));
  /**
   * The pair in hand is reserved for its line. Already reserved for it: the answer changes nothing (see reservePair), so
   * the next scan does not wait for it (3 s each, 2026-12-30), only the label of its parcel does.
   */
  const holdPair = async (unitId: string, row: ShippingRow, reserved: boolean): Promise<{ error: unknown } | null> => {
    const asked = reservePair(unitId, row, reserved);
    if (!reserved) return asked;
    confirming.current.set(unitId, asked);
    void asked.finally(() => confirming.current.get(unitId) === asked && confirming.current.delete(unitId));
    return null;
  };

  /** After a claim: the shelf pair is reserved, a whole order closes by itself, a partial one shows its other pairs. */
  const afterClaim = async (entry: PackEntry, boxed: ScanSessionEntry | null, parceled: OrderEntry | null, known: ShippingRow[]) => {
    // The shelf pair in hand is reserved for the line it leaves for: the pair the board chose for that line (exact
    // pair, see chooseRow and routeLineTakesPair), never one that merely resembles it.
    const reserved = Boolean(entry.unitId && entry.row.pair?.allocationId && entry.row.pair.unitId === entry.unitId);
    if (entry.unitId && linked) {
      const refused = await holdPair(entry.unitId, entry.row, reserved);
      if (refused) {
        // Not reserved: the pair goes back out of the carton or parcel, so no other station finds it held by one that never was.
        if (boxed) await packing.store.remove([boxed]);
        if (parceled) await orders.store.remove([parceled]);
        flow.notify("error", "Paire non réservée.", errorMessage(refused.error));
        return;
      }
    }
    const inCartons = packing.store.getSnapshot().all;
    const parcel = parcelsOf([...orderEntriesOf(orders.store.getSnapshot().all), ...boxEntriesOf(inCartons, known)], known).find((p) => p.key === entry.parcel);
    // A whole order closes by itself, as on the scan screen; a carton and a partial order wait for the person.
    if (parcel && parcel.kind === "ORDER" && parcel.complete) {
      await closeOrder(parcel);
      return;
    }
    if (isBooked(entry)) void markBook(entry.row, "PACKED", { note: `Mise en colis (${entry.parcelLabel}).` });
    if (parcel && parcel.kind === "ORDER") return fillParcel(parcel, known);
    flow.notify("ok", entry.parcelLabel, headOf(entry.row));
  };

  /**
   * An order with several open pairs: the person sees where each one is (here, its arrival date, not bought), scans or
   * ticks the ones that leave in this parcel. One parcel, one label; « Attendre » keeps it open.
   */
  const fillParcel = async (parcel: Parcel, lines: ShippingRow[], note?: string) => {
    // Read before this pair went in: the pieces of its line are dealt again around it.
    const known = packedNow(lines);
    const parcelNow = () => parcelsOf(orderEntriesOf(orders.store.getSnapshot().all), known).find((p) => p.key === parcel.key) ?? parcel;
    const others = siblingsOf(parcel.entries[0].parcel, known, new Set(parcel.entries.map((e) => e.key)), new Set(), parcel.entries.map((e) => e.scanCode ?? "").filter(Boolean));
    // The parcels scanned meanwhile do not wait for the answer to print.
    scanTurn.current?.done();
    setPairsSaid(note ? { ok: true, text: note } : null);
    const answer = askPairs({ orderLabel: parcel.label, parcelKey: parcel.entries[0].parcel, inParcel: parcel.entries, siblings: others });
    void feedWindow();
    const keys = await answer;
    if (keys === null) {
      const now = parcelNow();
      flow.notify("info", `${parcel.label} · ${now.entries.length} sur ${now.expected}`, "Colis ouvert : scanner une de ses paires pour continuer.");
      return;
    }
    for (const key of keys) {
      const s = others.find((o) => o.row.key === key);
      if (!s) continue;
      // A piece of a stock box: it leaves the stock with the parcel, reserved for its line as when it is scanned.
      const piece = isBoxPiece(s.row) ? s.row.pair!.unitId : null;
      const got = await intoOrderParcel(s.row, piece, null, "MANUAL");
      // Refused (said on the screen): the parcel stays open, it never leaves without a pair the person ticked.
      if (!got) return;
      if (!piece || !linked) continue;
      const refused = await holdPair(piece, s.row, Boolean(s.row.pair?.allocationId));
      if (refused) {
        await orders.store.remove([got.parceled]);
        flow.notify("error", "Paire non réservée.", errorMessage(refused.error));
        return;
      }
    }
    await closeOrder(parcelNow());
  };

  /**
   * A pair already in an open parcel of this desk is scanned again: its parcel opens again, with what is missing
   * (2026-12-30: « déjà dans un colis », and no way on). false: no such parcel here.
   */
  const reopenParcel = async (what: Parameters<typeof openParcelOf>[1], scanned?: string): Promise<boolean> => {
    const mine = orderEntriesOf(orders.store.getSnapshot().all);
    const key = openParcelOf(mine, what);
    if (!key) return false;
    const inside = mine.find((e) => e.parcel === key && !e.station)!;
    const known = (await knownRows(inside.key)).filter((r) => !isAway(r.key) || r.key === inside.key);
    const parcel = parcelsOf(mine, known).find((p) => p.key === key);
    if (!parcel) return false;
    await fillParcel(parcel, known, `${scanned ?? "Cette paire"} : déjà dans ce colis.`);
    return true;
  };
  /** The carton a stock pair lies in, for the words of a second scan. */
  const cartonHolding = (pairs: readonly string[]): string | null => {
    const at = packing.store.getSnapshot().all.find((e) => e.warehouseUnitId && pairs.includes(e.warehouseUnitId));
    return at ? `Déjà dans le carton ${at.boxLabel ?? "Autre adresse"}${at.station ? ` (${at.stationLabel ?? at.station})` : ""}.` : null;
  };

  /**
   * Our pair label, read by the warehouse. A pair still reserved for a cancelled order is given back here, by the person
   * who holds it (it used to answer « ne peut pas partir » with nothing to do, and stayed off sale), then read again:
   * the next order that waits for it takes it, or it goes back to its place.
   */
  const readPairScan = async (code: string): Promise<ShippingScan> => {
    const scan = await whGet<ShippingScan>("shipping/scan", { code });
    const hold = scan.kind === "PAIR" ? scan.pair?.cancelledHold : undefined;
    if (!hold) return scan;
    // The server alone decides (the order must be cancelled): this desk never frees a reservation by itself.
    await whGesture("shipping/release-cancelled", { opKey: newOpKey("release"), unitId: scan.pair!.unitId });
    const again = await whGet<ShippingScan>("shipping/scan", { code });
    freed.current = { code, title: `Commande ${hold.orderRef} annulée : paire libérée.`, detail: again.pair?.locationCode ? `À remettre en ${again.pair.locationCode}.` : "À ranger." };
    return again;
  };
  /** The pair just given back by `readPairScan`, for the words of this very scan when no other order takes it. */
  const freed = useRef<{ code: string; title: string; detail: string } | null>(null);

  /**
   * A code scanned while « quelles paires dans ce colis » is open: the other pair of the order it names joins the
   * parcel at once (green in the window). A shelf pair by its own label only (exact pair, reserved for its line), an
   * arrived pair by its barcode or parcel number. Every pair of the order in hand: the parcel leaves by itself.
   */
  const scanIntoDialog = async (code: string, waiting?: LineItem): Promise<{ ok: boolean; text: string }> => {
    const req = pairsRef.current;
    if (!req) return { ok: false, text: "Fenêtre fermée." };
    let sibling: Sibling | undefined;
    let unitId: string | null = null;
    let via: PackEntry["via"];
    /** A pair of another order: this parcel stays open and that pair goes to its own, as if scanned on the page. */
    const toItsOwnOrder = (): { ok: boolean; text: string } => {
      // Scanned before the window opened: it is still first in line, its turn comes when the window closes.
      if (waiting) waiting.state = "WAITING";
      answerPairs(null);
      if (!waiting) onScan(code);
      return { ok: true, text: "" };
    };
    const kind = classifyScan(code).kind;
    if (kind === "UNIT_LABEL" || kind === "CASE_LABEL") {
      const scan = await readPairScan(code);
      const { taken, pairs } = await takenNow();
      const names = scan.pair ? (scan.pair.boxUnitIds ?? [scan.pair.unitId]) : [];
      if (scan.pair && !scan.pair.boxUnitIds && req.inParcel.some((e) => e.unitId === scan.pair!.unitId)) return { ok: false, text: `${shortRefOf(scan.pair.unitId)} : déjà dans ce colis. Scanner l'autre.` };
      const known = packedNow(rowsRef.current);
      // This order first: an identical pair may answer several.
      const ours = chooseRow({ ...scan, rows: scan.rows.filter((r) => orderParcelKey(r) === req.parcelKey) }, taken, pairs, known.filter((r) => orderParcelKey(r) === req.parcelKey));
      const picked = ours.ok ? ours : chooseRow(scan, taken, pairs, known);
      if (!picked.ok) return { ok: false, text: freed.current?.code === code ? `${freed.current.title} ${freed.current.detail}` : (cartonHolding(names) ?? picked.message) };
      sibling = req.siblings.find((s) => s.row.key === picked.row.key);
      if (!sibling) return toItsOwnOrder();
      unitId = picked.unitId;
      via = "LABEL";
    } else {
      const found = siblingForCode(code, req.siblings);
      if (!found.ok) {
        const again = req.inParcel.some((e) => (isGtinCode(code) ? e.row.gtin && Number(e.row.gtin) === Number(code) : sameTracking(e.scanCode, code) || sameTracking(e.row.tracking, code)));
        if (again) return { ok: false, text: "Déjà dans ce colis. Scanner l'autre." };
        const { taken, pairs } = await takenNow();
        const known = packedNow(rowsRef.current);
        const other = rowOfParcel(index, rowsRef.current, code) ?? boxPieceFor(code, known, taken, pairs) ?? known.find((r) => isGtinCode(code) && !taken.has(r.key) && !isShelfPair(r) && Number(r.gtin) === Number(code));
        if (other && orderParcelKey(other) !== req.parcelKey) return toItsOwnOrder();
        // Only the server may know it: looked up once the window is closed, as if it had not been open.
        if (waiting) waiting.state = "LATER";
        return { ok: false, text: found.message };
      }
      sibling = found.sibling;
      if (isBoxPiece(sibling.row)) unitId = sibling.row.pair!.unitId;
      via = isGtinCode(code) ? "GTIN" : "AWB";
    }
    let refused = "";
    const got = await intoOrderParcel(sibling.row, unitId, code, via, (m) => (refused = m));
    if (!got) return { ok: false, text: refused || "Paire non ajoutée au colis." };
    // The shelf pair in hand is reserved for its line, as when it is scanned first.
    const reserved = Boolean(unitId && sibling.row.pair?.allocationId && sibling.row.pair.unitId === unitId);
    if (unitId && linked) {
      const refused = await holdPair(unitId, sibling.row, reserved);
      if (refused) {
        await orders.store.remove([got.parceled]);
        return { ok: false, text: `Paire non réservée : ${errorMessage(refused.error)}` };
      }
    }
    if ((unitId && linked) || isPicked(sibling.row)) void markBook(sibling.row, "PACKED", { note: `Mise en colis (${req.orderLabel}).` });
    const key = sibling.row.key;
    const next: OrderPairsRequest = { ...req, inParcel: [...req.inParcel, got.entry], siblings: req.siblings.filter((s) => s.row.key !== key) };
    showPairs(next);
    const words = `${headOf(sibling.row)} : dans le colis.`;
    // Every open pair of the order is in the parcel: it leaves now, as a whole order does on its last scan.
    if (next.siblings.length === 0) answerPairs([]);
    return { ok: true, text: words };
  };

  /** Codes scanned in the window while the one before is looked up, and « Attendre » clicked meanwhile. */
  const inWindow = useRef<string[]>([]);
  const feeding = useRef(false);
  const waitAsked = useRef(false);
  /**
   * Every scan of the open window, one after the other: first those made on the page while it was opening (the second
   * box of #8371 waited behind the window until it closed, no label came out, 2026-12-30), then those made in it.
   */
  const feedWindow = async (): Promise<void> => {
    if (feeding.current) return;
    feeding.current = true;
    setPairsBusy(true);
    try {
      while (pairsRef.current && !waitAsked.current) {
        const item = line.current.find((i) => i.state === "WAITING");
        const code = item?.code ?? inWindow.current.shift();
        if (!code) break;
        if (item) item.state = "TAKEN";
        const said = await scanIntoDialog(code, item).catch((err) => ({ ok: false, text: errorMessage(err) }));
        if (item?.state === "TAKEN") {
          inLine.current.delete(code);
          item.turn.done();
        }
        setPairsSaid(said.text ? said : null);
        if (!said.ok && !wh.muted) beep("error");
      }
    } finally {
      feeding.current = false;
      setPairsBusy(false);
    }
    if (waitAsked.current && pairsRef.current) answerPairs(null);
    waitAsked.current = false;
    // The window closed on the scan before: the rest are scans of the page.
    if (!pairsRef.current) for (const code of inWindow.current.splice(0)) onScan(code);
  };

  /**
   * A pair of a customer order. Alone in its order (no other open pair): it leaves at once, no parcel at all (scan →
   * label). With other open pairs: its order's parcel, and the person chooses which pairs leave together.
   */
  const orderScan = async (row: ShippingRow, unitId: string | null, scanCode: string | null, via: PackEntry["via"], list: ShippingRow[], turn?: Turn) => {
    // A pair whose label just came out may still be in the list: it is no longer a pair of this order to wait for.
    const known = list.filter((r) => r.key === row.key || !isAway(r.key));
    if (siblingsOf(orderParcelKey(row), known, new Set([row.key])).length) {
      const got = await intoOrderParcel(row, unitId, scanCode, via);
      if (got) await afterClaim(got.entry, null, got.parceled, known);
      return;
    }
    const wanted: OrderEntry = { key: row.key, parcel: orderParcelKey(row), parcelLabel: row.orderRef, at: new Date().toISOString(), row, unitId, box: null, scanCode, via };
    const [entry] = orderEntriesOf([wanted]);
    // The shelf pair in hand is reserved for the line first (it leaves the stock when the channel has the shipment).
    const reserved = Boolean(unitId && row.pair?.allocationId && row.pair.unitId === unitId);
    if (unitId && linked) {
      const refused = await holdPair(unitId, row, reserved);
      if (refused) {
        flow.notify("error", "Paire non réservée.", errorMessage(refused.error));
        return;
      }
    }
    sendBehind({ key: entry.parcel, kind: "ORDER", foreign: null, label: row.orderRef, channelLabel: row.channelLabel, entries: [entry], expected: 1, complete: true }, scanCode, turn ?? takeTurn());
  };

  /** Our own pair label (shelf pairs): the warehouse decides which line it serves (exact pair), never /scan. */
  const scanPairLabel = async (code: string) => {
    const scan = await readPairScan(code);
    // Every open carton and parcel of every station, read now: a pair another station holds is refused here and by the server.
    const { taken, pairs, cartons } = await takenNow();
    // The line is read again when this screen does not list it yet (its other pieces decide too).
    const lines = scan.rows.length ? await knownRows(scan.rows[0].key) : packedNow(rowsRef.current);
    const picked = chooseRow(scan, taken, pairs, lines);
    if (!picked.ok) {
      const names = scan.pair ? (scan.pair.boxUnitIds ?? [scan.pair.unitId]) : [];
      if (freed.current?.code === code) flow.notify("warn", freed.current.title, freed.current.detail);
      else if (names.some((id) => pairs.has(id)) && (await reopenParcel({ pairs: names }, scan.pair!.boxUnitIds ? scan.pair!.name : shortRefOf(scan.pair!.unitId)))) return;
      else flow.notify(picked.tone, cartonHolding(names) ?? picked.message);
      return;
    }
    await packStockPair(picked.row, picked.unitId, code, "LABEL", cartons);
  };

  /** A pair or a piece of our stock and the line it leaves for: its Galaxus carton, or its order's parcel. */
  const packStockPair = async (row: ShippingRow, unitId: string | null, code: string | null, via: PackEntry["via"], cartons?: ScanSessionEntry[]) => {
    if (row.channel === BOX_CHANNEL) {
      if (!row.gtin) {
        flow.notify("error", "Ligne sans code-barres.", row.orderRef);
        return;
      }
      const reserved = row.pair?.allocationId && row.pair.unitId === unitId ? row : null;
      // Only a pair's own label is unique in a carton: a box label covers every piece of the box.
      const labelCode = code && classifyScan(code).kind === "UNIT_LABEL" ? code.trim() : null;
      const got = await packBox(row.gtin, unitId, labelCode, false, cartons, reserved);
      if (got) await afterClaim(got.entry, got.boxed, null, got.known);
      return;
    }
    await orderScan(row, unitId, code, via, await knownRows(row.key));
  };

  /** /scan named an order line (Shopify, Galaxus direct, Decathlon): the unit enters its order's parcel, else ships as on /scan. */
  const orderLine = async (a: Extract<ScanAction, { kind: "GALAXUS_DIRECT" | "SHOPIFY_FULFILL" | "DECATHLON_SHIP" }>, code: string, scan: ScanResult, reading: ReturnType<typeof takenNow> = takenNow()): Promise<void> => {
    const target = a.target;
    if (!target || !target.lineRef) return shipLikeScan(a, code, scan);
    const { taken } = await reading;
    for (const k of awayKeys()) taken.add(k);
    let known = rowsRef.current;
    let found = rowForTarget(known, target, taken, code);
    if (!found.ok && found.reason === "NOT_ON_BOARD") {
      known = await rereadRows();
      found = rowForTarget(known, target, taken, code);
    }
    if (!found.ok) {
      // A line the order book does not list (yet): shipped exactly as /scan ships it.
      if (found.reason === "NOT_ON_BOARD") return shipLikeScan(a, code, scan);
      // Two identical pairs scanned in a row: the first one's label is still being made, so the channel still names its
      // order. Once it is out, the same barcode names the next order.
      const before = [...sending.current.values()].filter((s) => s.row.channel === target.channel && sameId(s.row.lineRef, target.lineRef));
      if (found.reason === "ALL_TAKEN" && isGtinCode(code) && before.length) {
        scanTurn.current?.done();
        await Promise.all(before.map((s) => s.settled));
        return treatScan(code);
      }
      if (found.reason === "ALL_TAKEN") {
        const held = known.filter((r) => r.channel === target.channel && sameId(r.lineRef, target.lineRef));
        for (const r of held) if (await reopenParcel({ key: r.key }, headOf(r))) return;
      }
      flow.notify("warn", found.message);
      return;
    }
    const via = a.kind === "GALAXUS_DIRECT" ? (a.source === "gtin" ? "GTIN" : "AWB") : a.kind === "SHOPIFY_FULFILL" ? (a.source === "gtin" ? "GTIN" : "AWB") : isGtinCode(code) ? "GTIN" : "AWB";
    await orderScan(found.row, isBoxPiece(found.row) ? found.row.pair!.unitId : null, via === "AWB" && scan.awb ? scan.awb : code, via, known);
  };

  /**
   * The /scan way, for a line the board does not know: the scanned pair only (one scan, one pair; the other pairs of
   * the order stay open and leave with their own scan). No question asked.
   */
  const shipLikeScan = async (a: Extract<ScanAction, { kind: "GALAXUS_DIRECT" | "SHOPIFY_FULFILL" | "DECATHLON_SHIP" }>, code: string, scan: ScanResult): Promise<void> => {
    // Its label prints as soon as it is made: after the parcels scanned before.
    await scanTurn.current?.mine();
    if (a.kind === "GALAXUS_DIRECT") {
      const selection: DirectShipSelection = [{ lineId: a.lineId, quantity: 1 }];
      return report(`Galaxus ${a.orderLabel}`, await galaxusDirectLabel({ orderDbId: a.orderDbId, selection, requiresDeliveryNote: a.requiresDeliveryNote }));
    }
    if (a.kind === "DECATHLON_SHIP") {
      return report(`Decathlon ${a.orderRef}`, await decathlonShip({ orderRef: a.orderRef, items: [{ lineId: a.lineId, quantity: a.quantity }] }));
    }
    const m = a.match;
    const label = `Shopify ${m.shopifyOrderName ?? m.shopifyOrderId ?? ""}`.trim();
    const scannedId = (m.openUnits ?? []).find((u) => u.isScannedLine)?.lineItemId || m.shopifyLineItemId || "";
    if (!scannedId) return flow.notify("error", `${label} : ligne de commande introuvable.`, "Chercher la commande dans la liste et « Mettre en colis ».");
    // Several open pairs: the scanned one only, said so (Shopify needs it named).
    const several = Boolean(m.unitSelection?.requiresPopup);
    const selectedUnits = several ? [{ lineItemId: scannedId, quantity: 1 }] : [];
    const awb = scan.awb || code;
    const r = await fulfillShopify({
      awb,
      orderId: m.shopifyOrderId ?? null,
      lineItemId: scannedId,
      selectedUnits,
      unitSelectionConfirmed: several || a.unitSelectionConfirmed,
      gtinFulfill: a.gtinFulfill,
      trackingUrl: m.trackingUrl ?? null,
      idempotencyKey: shopifyScanIdempotencyKey(awb, scannedId, selectedUnits, "emballage"),
    });
    report(label, several && r.ok ? { ...r, message: `${r.message} Seulement la paire scannée : les autres de la commande partiront avec leur scan.` } : r);
  };

  /** A typed search (SKU, style code, order, name): the open orders below, and the /scan search. */
  const searchFor = async (q: string) => {
    setSearch(q);
    setTab("all");
    setShown(PAGE);
    const [sugg, hist] = await Promise.all([
      fetch(`/api/scan-awb/suggest?q=${encodeURIComponent(q)}&limit=8`, { cache: "no-store" })
        .then((res) => res.json() as Promise<{ ok?: boolean; items?: SuggestItem[] }>)
        .catch(() => null),
      whGet<{ hits: SearchHit[] }>("shipping/search", { q }).catch(() => null),
    ]);
    setSuggestions(sugg?.ok && Array.isArray(sugg.items) ? sugg.items : []);
    setHistory((hist?.hits ?? []).filter((h) => h.open === 0).slice(0, 8));
    flow.notify("info", `Recherche « ${q} »`, "Choisir la commande dans la liste, ou scanner la paire.");
  };

  /** A scan the book of this screen does not answer alone: asked to the server, one after the other. */
  const treatScan = async (code: string): Promise<void> => {
    setWhy(null);
    setUnknownCode(null);
    // The surplus card waits for the box barcode: this scan names the pair, nothing else happens.
    if (surplus?.verdict.needsBarcode && isGtinCode(code)) {
      const gtin = code.replace(/\D/g, "");
      setSurplus({ ...surplus, verdict: { ...surplus.verdict, needsBarcode: false, identity: { ...surplus.verdict.identity, gtin } } });
      flow.notify("ok", "Code-barres pris : vérifier la paire, puis « Mettre en stock ».");
      return;
    }
    setSurplus(null);
    // Our own pair label: the exact pair, reserved for its line.
    const own = classifyScan(code).kind;
    if (own === "UNIT_LABEL" || own === "CASE_LABEL") return scanPairLabel(code);
    // Typed by hand (SKU, style code, name): a search, never an action.
    if (looksLikeManualQuery(code)) return searchFor(code);
    const auto = shouldAllowScanAutoActions({ code, fromScannerBurst: true });
    // Read while the server looks the code up.
    const reading = takenNow();
    reading.catch(() => undefined);
    setSuggestions([]);
    setHistory([]);
    // Identical pieces kept in a stock box have no label each: their barcode is enough, the order book says who waits.
    if (boxPieceFor(code, rowsRef.current, new Set(), new Set())) {
      const { taken, pairs, cartons } = await reading;
      const piece = boxPieceFor(code, packedNow(rowsRef.current), taken, pairs);
      if (piece) return packStockPair(piece, piece.pair!.unitId, code, "GTIN", cartons);
      // Every piece that waits is in a parcel: the one open here shows again.
      for (const r of rowsRef.current) if (isBoxPiece(r) && sameGtin(r.gtin, code) && taken.has(r.key) && (await reopenParcel({ key: r.key }, headOf(r)))) return;
    }
    // The /scan engine: AWB of any carrier, live StockX lookup, inbound packages, Galaxus/Decathlon tracking,
    // StockX purchase units, GTIN fallback, style SKU. A miss is logged by the route (WarehouseScanMiss).
    const res = await whFetch("/api/scan-awb", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, scanSessionKey: null }) });
    const scan = (await res.json().catch(() => ({ ok: false, status: "ERROR", awb: code, match: null }))) as ScanResult;
    const actions = planScan(scan, { allowAutoActions: auto });
    let acted = false;
    boxRefusal.current = null;
    for (const a of actions) {
      switch (a.kind) {
        case "DEMO":
          flow.notify("info", "Code de démonstration : à utiliser sur /scan.");
          acted = true;
          break;
        case "RETURN_HOME":
          report(`Retour maison ${scan.inboundHome?.stockxOrderNumber ?? ""}`.trim(), await returnToHome(scan.awb || scan.inboundHome?.stockxAwb || scan.inboundHome?.stockxOrderNumber || code));
          acted = true;
          break;
        case "GALAXUS_WAREHOUSE_SHIPMENT":
          if (a.reprint && a.shipmentId) report("Envoi Galaxus entrepôt déjà fait", await warehouseShipmentLabel(a.shipmentId));
          else flow.notify("info", "Envoi Galaxus entrepôt déjà fait pour ce colis.");
          acted = true;
          break;
        case "NOTICE":
          flow.notify(a.tone === "warn" ? "warn" : "info", a.text);
          acted = true;
          break;
        case "GALAXUS_DIRECT":
        case "SHOPIFY_FULFILL":
        case "DECATHLON_SHIP":
          await orderLine(a, code, scan, reading);
          acted = true;
          break;
        case "DECATHLON_REPRINT":
          report(`Decathlon ${a.orderId} (déjà expédiée)`, await decathlonReprint(a.orderId, a.shipmentId));
          acted = true;
          break;
        case "CHANNEL_CHOICE": {
          // Same barcode open in a Galaxus warehouse order and a direct one: the oldest order gets the pair.
          const pick = oldestGalaxusTarget(scan);
          await toGalaxus(pick.to, code, scan, pick.order ? `${orderRef(pick.order)}, la plus ancienne` : null);
          acted = true;
          break;
        }
        case "PACK_BOX": {
          const got = await packBox(code, null, null, acted || a.mainScanHandled, (await reading).cartons);
          if (got) {
            await afterClaim(got.entry, got.boxed, null, got.known);
            acted = true;
          }
          break;
        }
      }
    }
    // The carton refused it as already packed, and said so. The same parcel read twice: nothing to add.
    const alreadyPacked = !acted && /already in the packing box|already packed/i.test(boxRefusal.current ?? "");
    if (alreadyPacked && !isGtinCode(code)) return;
    if (!acted) {
      // Nothing left: say why (shipped, cancelled, not linked, unknown), from the scan and from the order book, and
      // when the pair in hand has no order any more (cancelled, double buy, buy without order), the card that puts it in stock.
      const [book, verdict] = await Promise.all([whGet<ShippingScan>("shipping/scan", { code }).catch(() => null), surplusVerdict(code, scan)]);
      const registry = book?.kind === "NOTHING" && /^Rien à expédier/.test(book.message) ? book.message : null;
      // The other barcode of an article kept in a stock box: only the warehouse knows it.
      if (book?.kind === "PRODUCT") {
        const { taken, pairs, cartons } = await takenNow();
        const picked = chooseRow(book, taken, pairs, packedNow(rowsRef.current));
        if (picked.ok && isBoxPiece(picked.row)) return packStockPair(picked.row, picked.unitId, code, "GTIN", cartons);
      }
      if (verdict.surplus) {
        const words = surplusWords(verdict);
        setSurplus({ code, verdict, seq: ++surplusSeq.current });
        flow.notify("warn", words.title, verdict.needsBarcode ? "Scanne le code-barres de la boîte." : words.detail);
        // A bare barcode may be another code than the order's: the list offers « C'est cette paire » (the code is remembered).
        if (verdict.evidence === "NONE" && verdict.identity.gtin) {
          setUnknownCode(verdict.identity.gtin);
          setSearch("");
        }
      } else if (!alreadyPacked) {
        const explanation = explainNothing(scan, code, registry);
        setWhy({ explanation, scan });
        flow.notify("warn", explanation.title, explanation.lines[0]);
        if (!registry && !scan.gtin?.orders?.length) setSearch(code);
      }
      setShown(PAGE);
      setTab("all");
    }
  };
  const flow = useScanFlow(treatScan);

  /** Which open pair each parcel number was bought for, ready before the scan. */
  const index = useMemo(() => parcelIndex(rows), [rows]);
  const lastScan = useRef<{ code: string; at: number } | null>(null);
  /** Parcel numbers waiting for their answer: read twice, they are treated once (two identical pairs share a barcode, not a parcel). */
  const inLine = useRef(new Set<string>());
  /** The scans not treated yet, in order: the window that opens meanwhile takes them (feedWindow). */
  const line = useRef<LineItem[]>([]);

  /** The rest of a scan, after the ones before it. It holds its print turn until its parcel takes it, or it is over. */
  const inTurn = (code: string, turn: Turn, work: () => Promise<void>) => {
    if (!isGtinCode(code)) inLine.current.add(code);
    const item: LineItem = { code, turn, state: "WAITING" };
    line.current.push(item);
    flow.enqueue(async () => {
      line.current = line.current.filter((i) => i !== item);
      if (item.state === "TAKEN") return;
      scanTurn.current = turn;
      try {
        await work();
      } finally {
        if (scanTurn.current === turn) {
          scanTurn.current = null;
          turn.done();
        }
        inLine.current.delete(code);
      }
    });
    if (pairsRef.current) void feedWindow();
  };

  /**
   * Every scan of the desk, taken at once even while others are treated. A parcel number the book knows is answered on
   * the spot; the rest is asked to the server, in order.
   */
  const onScan = (raw: string) => {
    const code = cleanScan(raw);
    if (!code) return;
    const now = Date.now();
    const last = lastScan.current;
    if (last && last.code === code && now - last.at < 500) return;
    lastScan.current = { code, at: now };
    if (isSharedBoxCode(code)) return flow.notify("warn", SHARED_BOX_CODE_WORDS.title, SHARED_BOX_CODE_WORDS.detail);
    if (inLine.current.has(code)) return flow.notify("info", "Déjà scanné : recherche en cours.");
    const row = surplus?.verdict.needsBarcode ? null : rowOfParcel(index, rowsRef.current, code);
    if (!row) return inTurn(code, turns.take(), () => treatScan(code));
    if (sending.current.has(row.key)) return flow.notify("info", `${row.orderRef} : déjà scanné, étiquette en cours.`);
    const held = [...orders.store.getSnapshot().all.filter((e) => !e.station).map((e) => e.key), ...packing.store.getSnapshot().all.map(sessionUnitKey)];
    // Already in a parcel, or just left: the server says where it is.
    if (held.includes(row.key) || isAway(row.key))
      return inTurn(code, turns.take(), async () => {
        if (!(await reopenParcel({ key: row.key }, headOf(row)))) await treatScan(code);
      });
    setWhy(null);
    setUnknownCode(null);
    setSurplus(null);
    setSuggestions([]);
    setHistory([]);
    const awb = normalizeAwb(code) || code;
    if (row.channel === BOX_CHANNEL) {
      return inTurn(code, turns.take(), async () => {
        const got = await packBox(code, null, null, false, packing.store.getSnapshot().all);
        if (got) await afterClaim(got.entry, got.boxed, null, got.known);
      });
    }
    const alone = !siblingsOf(orderParcelKey(row), rows.filter((r) => !isAway(r.key)), new Set([row.key])).length;
    if (alone) return void orderScan(row, null, awb, "AWB", rows, turns.take());
    inTurn(code, turns.take(), () => orderScan(row, null, awb, "AWB", rowsRef.current));
  };

  // Sent here by the reception desk (?code=): that pair is scanned once the orders are read. The address forgets it, a
  // page reloaded never packs it a second time.
  const sentHere = useRef(false);
  useEffect(() => {
    if (!d || sentHere.current) return;
    sentHere.current = true;
    const code = new URLSearchParams(window.location.search).get("code");
    if (!code || wh.readOnly) return;
    window.history.replaceState(null, "", window.location.pathname);
    onScan(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d]);

  /** Remember the barcode for this model and size, then scan it again: the engine takes the oldest order of the pair. */
  const learnBarcode = async (row: ShippingRow) => {
    const code = unknownCode;
    if (!code || !row.gtin) return;
    if (!window.confirm(`Le code ${code} est bien celui de :\n\n${row.productName}${row.sizeLabel ? ` (${row.sizeLabel})` : ""}\n\nIl sera retenu pour les prochaines fois.`)) return;
    let linked = false;
    await flow.run(async () => {
      const res = await whFetch("/api/scan-awb/link-barcode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scanned: code, orderGtin: row.gtin, name: row.productName, sizeLabel: row.sizeLabel }) });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !body?.ok) return flow.notify("error", body?.error ?? "Le code-barres n'a pas pu être enregistré.");
      linked = true;
    });
    if (!linked) return;
    setUnknownCode(null);
    setSurplus(null);
    setSearch("");
    onScan(code);
  };

  /**
   * "Mettre en colis" from the list: the pair in hand has no readable label. Whatever the list says of its
   * supply (« Pas encore là », no date): the pair is in hand, it ships — no question asked (owner, 2026-12-18).
   */
  const addByHand = async (row: ShippingRow) => {
    const { taken } = await takenNow();
    if (taken.has(row.key)) {
      if (!(await reopenParcel({ key: row.key }, headOf(row)))) flow.notify("warn", "Cette paire est déjà dans un colis.");
      return;
    }
    await orderScan(row, isBoxPiece(row) ? row.pair!.unitId : null, null, "MANUAL", rowsRef.current);
  };

  /** The pair of a barcode open in both Galaxus flows goes to the order chosen (the oldest). */
  const toGalaxus = async (to: "BOX" | "DIRECT", code: string, scan: ScanResult, because: string | null) => {
    if (to === "BOX") {
      const got = await packBox(code, null, null);
      if (got) {
        await afterClaim(got.entry, got.boxed, null, got.known);
        if (because) flow.notify("ok", `${got.entry.parcelLabel} · carton Galaxus`, `${headOf(got.entry.row)}. Code ouvert aussi en direct : ${because}.`);
      }
      return;
    }
    const g = scan.gtin;
    const orderDbId = String(g?.autoDirectOrderDbId ?? "").trim();
    const lineId = String(g?.autoDirectLineId ?? "").trim();
    if (!g || !orderDbId || !lineId) return flow.notify("error", "Aucune commande Galaxus direct pour ce code-barres.");
    const row = g.orders.find((o) => String(o.galaxusOrderDbId ?? "") === orderDbId && o.isDirectDelivery);
    await orderLine(
      {
        kind: "GALAXUS_DIRECT",
        source: "gtin",
        orderDbId,
        lineId,
        orderLabel: String(row?.galaxusOrderId ?? orderDbId),
        requiresDeliveryNote: Boolean(row?.physicalDeliveryNoteRequired),
        openUnits: [],
        unitSelection: { requiresPopup: false },
        remaining: 1,
        productName: String(row?.productName ?? g.productName ?? "Item"),
        target: { channel: "GALAXUS_DIRECT", orderKey: orderDbId, lineRef: lineId },
      },
      code,
      scan
    );
  };

  /** "Mettre en carton" from the list: the bought pair of a Galaxus warehouse order, by its barcode (as a scan). */
  const boxByHand = async (row: ShippingRow) => {
    if (!row.gtin) return flow.notify("error", "Ligne sans code-barres : scanner la paire.");
    if (isBoxPiece(row)) return packStockPair(row, row.pair!.unitId, null, "MANUAL");
    const got = await packBox(row.gtin, null, null);
    if (got) await afterClaim(got.entry, got.boxed, null, got.known);
  };

  /** Every carton of this station leaves at once: one shipment and its documents per carton, one after the other. */
  const closeAllCartons = async () => {
    const mine = parcels.filter((p) => p.kind === "BOX" && !p.foreign && p.entries.length);
    if (!mine.length) return;
    const pairs = mine.reduce((n, p) => n + p.entries.length, 0);
    if (!window.confirm(`Expédier ${mine.length} carton(s), ${pairs} paire(s), et imprimer leurs documents ?`)) return;
    for (const p of mine) await closeCarton(p);
  };

  /** Every pair of this station's carton goes back out (nothing shipped). */
  const emptyCarton = async (parcel: Parcel) => {
    if (!window.confirm(`Vider ${parcel.label} (${parcel.entries.length} paire(s)) ? Rien n'est expédié, les paires redeviennent à emballer.`)) return;
    const inside = packing.store.getSnapshot().mine.filter((e) => sessionParcelKey(e) === parcel.key);
    const r = await packing.store.remove(inside);
    if (r.ok) markOut(boxEntriesOf(inside, rowsRef.current));
    flow.notify(r.ok ? "ok" : "warn", r.ok ? `${parcel.label} vidé.` : "Carton non vidé.", r.ok ? undefined : r.message);
  };

  // An order closed or cancelled elsewhere leaves its open parcel.
  useEffect(() => {
    if (!d || d.warnings.length) return;
    const open = new Set(rows.map((r) => r.key));
    const gone = orders.store.getSnapshot().mine.filter((e) => !open.has(e.key));
    if (gone.length) void orders.store.remove(gone);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, rows]);
  // A pair that left is forgotten once the list no longer shows it.
  useEffect(() => {
    const open = new Set(rows.map((r) => r.key));
    for (const key of gone.current.keys()) if (!open.has(key)) gone.current.delete(key);
  }, [rows]);

  const inParcels = useMemo(() => [...entries, ...boxEntriesOf(session, rows)], [entries, session, rows]);
  // Each station sees its own parcels and cartons only; another station's stay theirs (the server still refuses a pair they hold).
  const parcels = useMemo(() => parcelsOf(inParcels, rows).filter((p) => !p.foreign), [inParcels, rows]);
  // Hidden from the lists: pairs of a Galaxus carton (any station) and of this station's parcels. A pair in another
  // station's order parcel stays listed: it is not sent, any station may scan it.
  const inParcel = useMemo(() => new Set([...inParcels.filter((e) => e.box || !e.station).map((e) => e.key), ...sendingRows.map((r) => r.key)]), [inParcels, sendingRows]);
  const siblingsByParcel = useMemo(() => {
    const out = new Map<string, ReturnType<typeof siblingsOf>>();
    for (const p of parcels) {
      if (p.kind !== "ORDER") continue;
      const mine = new Set(p.entries.map((e) => e.key));
      const elsewhere = new Set([...inParcel].filter((k) => !mine.has(k)));
      out.set(p.key, siblingsOf(p.entries[0].parcel, rows, mine, elsewhere, p.entries.map((e) => e.scanCode ?? "").filter(Boolean)));
    }
    return out;
  }, [parcels, rows, inParcel]);
  const emptyBoxes = useMemo(() => DEFAULT_BOXES.filter((b) => !parcels.some((p) => p.kind === "BOX" && !p.foreign && p.key === sessionParcelKey({ boxKey: b.key }))), [parcels]);

  /** Everything each open row can be found by, read once per board. */
  const haystacks = useMemo(() => new Map(rows.map((r) => [r.key, haystackOf(r)])), [rows]);
  /** The open orders matching what is typed in the scan bar: best match first, then the ones to pack now. */
  const quick = useMemo(() => {
    if (!isQuickQuery(typed)) return null;
    const tokens = searchTokens(typed);
    const hits = rows.filter((r) => !inParcel.has(r.key) && rowMatches(r, tokens, haystacks.get(r.key)));
    const ranked = hits
      .map((r, i) => ({ r, i, rank: matchRank(r, tokens), here: isHere(r) ? 0 : 1 }))
      .sort((a, b) => a.rank - b.rank || a.here - b.here || a.i - b.i)
      .map((x) => x.r);
    return { q: typed.trim(), rows: ranked.slice(0, 6), total: ranked.length };
  }, [typed, rows, inParcel, haystacks]);
  const listRef = useRef<HTMLDivElement>(null);
  /** A result chosen under the scan bar: the list below shows that order, with its buttons. */
  const showOrder = (r: ShippingRow) => {
    setSearch(r.orderRef);
    setTab("all");
    setShown(PAGE);
    setSuggestions([]);
    setHistory([]);
    setClearScan((n) => n + 1);
    requestAnimationFrame(() => listRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const lists = useMemo(() => {
    const tokens = searchTokens(search);
    const match = (r: ShippingRow) => rowMatches(r, tokens, haystacks.get(r.key));
    const open = rows.filter((r) => !inParcel.has(r.key) && match(r));
    const byTab: Record<TabId, ShippingRow[]> = {
      here: open.filter(isHere),
      shelf: open.filter((r) => isShelfPair(r) && !isPicked(r)),
      coming: open.filter((r) => r.step === "ON_THE_WAY"),
      other: open.filter((r) => r.step === "OTHER_STOCK" || r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED"),
      all: open,
    };
    return byTab;
  }, [rows, inParcel, search, haystacks]);
  const list = lists[tab];

  if (!board.data) return board.error ? <ErrorNote error={board.error} onRetry={() => void board.reload()} /> : <Loading label="Lecture des commandes…" />;

  const busy = flow.busy || wh.readOnly;

  return (
    <>
      <PageHeader
        title="Emballage"
        actions={
          <span className="flex flex-wrap items-center gap-2">
            {shipLive ? null : <ShadowBadge />}
            <a className="text-xs text-slate-500 underline hover:text-slate-900 dark:hover:text-slate-100" href="/scan/direct-delivery">Ancien écran : Direct Delivery</a>
            <a className="text-xs text-slate-500 underline hover:text-slate-900 dark:hover:text-slate-100" href="/galaxus/warehouse-shipments">Ancien écran : envois Galaxus entrepôt</a>
            <a className="text-xs text-slate-500 underline hover:text-slate-900 dark:hover:text-slate-100" href="/warehouse/tv">TV</a>
            <Btn size="sm" onClick={() => setPrintSetup(true)}>Imprimantes</Btn>
          </span>
        }
      />

      <div className="mb-4 space-y-3">
        <ScanInput
          prompt="Scanner un colis ou une paire"
          hint="Numéro de colis (StockX, UPS, DHL, Poste…), code-barres de la paire, étiquette de rayon. Taper un SKU, une référence, une commande ou un nom : les commandes ouvertes qui correspondent s'affichent tout de suite."
          busy={flow.busy}
          queued={flow.waiting}
          disabled={wh.readOnly}
          onScan={onScan}
          onTyping={onTyping}
          clearKey={clearScan}
        />
        {quick && quick.total > 0 ? (
          <Card flush>
            <ul>
              {quick.rows.map((r) => (
                <li key={r.key} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => showOrder(r)}
                    className="grid w-full grid-cols-1 items-center gap-2 px-4 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-4"
                  >
                    <Article r={r} size={40} />
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold tabular-nums text-slate-900 dark:text-slate-100">{r.orderRef}</span>
                      <Chip>{r.channelLabel}</Chip>
                      {r.express ? <Chip tone="amber">Express</Chip> : null}
                    </span>
                    <Where r={r} />
                  </button>
                </li>
              ))}
            </ul>
            {quick.total > quick.rows.length ? (
              <div className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                {quick.total - quick.rows.length} autres : Entrée pour les voir toutes dans la liste.
              </div>
            ) : null}
          </Card>
        ) : null}
        <FeedbackBanner feedback={flow.feedback} />
        <MissedList items={flow.missed} onSeen={flow.clearMissed} />
        <SendingList rows={sendingRows} />
        {why && (why.explanation.lines.length > 1 || (why.scan?.gtin?.orders?.length ?? 0) > 0) ? <ExplainCard explanation={why.explanation} scan={why.scan} onClose={() => setWhy(null)} /> : null}
        {!shared ? (
          <Notice tone="amber">Colis et cartons ouverts : serveur injoignable ou non installé. Ce poste travaille seul (colis gardés dans ce navigateur, renvoyés au retour du serveur).</Notice>
        ) : null}
        {notices.map((n) => (
          <Notice key={n} tone="red" className="flex items-start justify-between gap-2">
            <span>{n}</span>
            <Btn
              size="sm"
              onClick={() => {
                packing.store.dismissNotice();
                orders.store.dismissNotice();
              }}
            >
              OK
            </Btn>
          </Notice>
        ))}
        {!board.data.available ? <Notice tone="amber">{board.data.reason}</Notice> : null}
        {d?.warnings.map((w) => (
          <Notice key={w} tone="red">
            {w}
          </Notice>
        ))}
      </div>

      {parcels.filter((p) => p.kind === "BOX" && !p.foreign && p.entries.length).length > 1 ? (
        <div className="mb-2 flex justify-end">
          <Btn variant="primary" disabled={busy} onClick={() => void flow.run(closeAllCartons)}>
            Fermer et expédier tous les cartons ({parcels.filter((p) => p.kind === "BOX" && !p.foreign && p.entries.length).length})
          </Btn>
        </div>
      ) : null}
      {parcels.length || emptyBoxes.length ? (
        <div className="mb-4 grid gap-3 lg:grid-cols-2">
          {parcels.map((p) => (
            <ParcelCard
              key={p.key}
              parcel={p}
              busy={busy}
              simulated={simulated[p.key] ?? null}
              siblings={siblingsByParcel.get(p.key) ?? []}
              orders={p.kind === "BOX" ? new Set(p.entries.map((e) => e.box?.orderDbId)).size : undefined}
              onClose={() => void flow.run(async () => void (await (p.kind === "BOX" ? closeCarton(p) : closeOrder(p))))}
              onRemove={removeEntry}
              onEmpty={p.kind === "BOX" && !p.foreign ? () => void flow.run(() => emptyCarton(p)) : undefined}
            />
          ))}
          {emptyBoxes.map((b) => (
            <EmptyBox key={b.key} label={b.label} />
          ))}
        </div>
      ) : null}

      <PendingDocs onDone={(title, words, ok) => flow.notify(ok ? "ok" : "warn", title, words)} />

      <ShippedList items={shipped} busy={busy} onReprint={(i) => i.reprint && void flow.run(async () => report(`${i.label} (réimpression)`, await reprint(i.reprint!)))} />

      {suggestions.length ? (
        <Card flush title="Recherche /scan" className="mb-4" actions={<Btn size="sm" onClick={() => setSuggestions([])}>Fermer</Btn>}>
          <ul>
            {suggestions.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2 text-sm last:border-0 dark:border-slate-800">
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-900 dark:text-slate-100">{s.productName}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {[s.sizeEU, s.styleSku || s.supplierPid, s.gtin, s.orderNumber || s.orderId, s.customerCity].filter(Boolean).join(" · ")}
                  </div>
                </div>
                <span className="flex items-center gap-2">
                  <Chip>{s.kind === "galaxus_direct" ? "Galaxus direct" : s.kind === "galaxus_warehouse" ? "Galaxus entrepôt" : s.kind === "shopify" ? "Shopify" : "Decathlon"}</Chip>
                  <Btn
                    size="sm"
                    onClick={() => {
                      setSearch(String(s.orderNumber || s.orderId));
                      setTab("all");
                      setSuggestions([]);
                    }}
                  >
                    Voir dans la liste
                  </Btn>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {history.length ? (
        <Card flush title="Déjà traitées (carnet de commandes)" className="mb-4" actions={<Btn size="sm" onClick={() => setHistory([])}>Fermer</Btn>}>
          <ul>
            {history.map((h) => (
              <li key={`${h.channel}:${h.lineRef}`} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2 text-sm last:border-0 dark:border-slate-800">
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-900 dark:text-slate-100">
                    {h.orderRef} · {h.productName}
                    {h.sizeLabel ? ` ${h.sizeLabel}` : ""}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">{[h.channelLabel, h.customerName, new Date(h.orderDate).toLocaleDateString("fr-CH")].filter(Boolean).join(" · ")}</div>
                </div>
                <Chip tone="slate">{[...new Set(h.units.map((u) => u.stateLabel))].join(", ")}</Chip>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {d ? (
        <>
          <div ref={listRef} className="flex scroll-mt-4 flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex-1">
              <Tabs<TabId>
                value={tab}
                onChange={(id) => {
                  setTab(id);
                  setShown(PAGE);
                }}
                tabs={[
                  { id: "here", label: "À emballer", count: lists.here.length, tone: "amber" },
                  { id: "shelf", label: "En rayon", count: lists.shelf.length },
                  { id: "coming", label: "En route", count: lists.coming.length },
                  { id: "other", label: "Pas encore là", count: lists.other.length },
                  { id: "all", label: "Toutes", count: lists.all.length },
                ]}
              />
            </div>
            <input
              className={inputCls + " w-56"}
              placeholder="Chercher (commande, SKU, nom…)"
              aria-label="Chercher dans la liste"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                // A search looks in every order, not only the tab that was open.
                if (e.target.value.trim()) setTab("all");
                setShown(PAGE);
              }}
            />
          </div>
          {surplus ? (
            <div className="mt-3">
              <SurplusCard
                key={`${surplus.code}-${surplus.seq}`}
                code={surplus.code}
                verdict={surplus.verdict}
                run={flow.run}
                onClose={() => {
                  setSurplus(null);
                  setUnknownCode(null);
                }}
              />
            </div>
          ) : null}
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
                      <Th />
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
                            {r.unitCount > 1 ? <Chip tone="blue">{`Paire ${r.unitNo}/${r.unitCount}`}</Chip> : null}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">{[r.customerName, r.channel === BOX_CHANNEL ? null : carrierOf(r)].filter(Boolean).join(" · ")}</div>
                        </Td>
                        <Td>
                          <Where r={r} />
                        </Td>
                        <Td className="text-right">
                          {unknownCode && r.gtin && !isShelfPair(r) ? (
                            <Btn size="sm" disabled={busy} onClick={() => void learnBarcode(r)}>
                              C&apos;est cette paire
                            </Btn>
                          ) : isShelfPair(r) && !isBoxPiece(r) ? (
                            <span className="text-xs text-slate-400">Scanner son étiquette</span>
                          ) : r.channel === BOX_CHANNEL ? (
                            <Btn size="sm" disabled={busy || !r.gtin} onClick={() => void flow.run(() => boxByHand(r))}>
                              Mettre en carton
                            </Btn>
                          ) : (
                            <Btn size="sm" disabled={busy} onClick={() => void flow.run(() => addByHand(r))}>
                              Mettre en colis
                            </Btn>
                          )}
                          {r.channel === "SHOPIFY" && (!r.countryCode || r.countryCode === "CH" || r.countryCode === "LI") ? (
                            <label className="ml-3 inline-flex cursor-pointer items-center gap-1.5 align-middle text-xs text-slate-600 dark:text-slate-300" title="Étiquette La Poste en A-Post (PostPac Priority)">
                              <input
                                type="checkbox"
                                className="h-4 w-4 accent-amber-500"
                                checked={expressChoice.get(orderParcelKey(r)) ?? leavesInAPost(r)}
                                onChange={(e) => toggleExpress(orderParcelKey(r), e.target.checked)}
                              />
                              Express A-Post
                            </label>
                          ) : null}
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

      <PrintSetup open={printSetup} onClose={() => setPrintSetup(false)} />
      <OrderPairsDialog
        request={pairsRequest}
        said={pairsSaid}
        busy={pairsBusy}
        onScan={
          wh.readOnly
            ? undefined
            : (code) => {
                inWindow.current.push(code);
                void feedWindow();
              }
        }
        express={(() => {
          const r = pairsRequest?.inParcel[0]?.row;
          if (!r || r.channel !== "SHOPIFY" || (r.countryCode && r.countryCode !== "CH" && r.countryCode !== "LI")) return null;
          return expressChoice.get(orderParcelKey(r)) ?? (pairsRequest?.inParcel.some((e) => leavesInAPost(e.row, e.unitId)) || false);
        })()}
        onExpress={(on) => {
          const r = pairsRequest?.inParcel[0]?.row;
          if (r) toggleExpress(orderParcelKey(r), on);
        }}
        onDone={(keys) => {
          // A pair is being put in: the window closes once it is.
          if (feeding.current) waitAsked.current = keys === null;
          else answerPairs(keys);
        }}
      />
    </>
  );
}

/**
 * The shelf pair in hand is reserved for its line. Sent also when it already is (`reserved`): the server keeps the
 * reservation and records that a person took the pair. Without that trace, an order cancelled later gave the pair back
 * « before preparation » and showed it on its shelf while it lay in a parcel. A refusal of that repeat changes nothing.
 */
async function reservePair(unitId: string, row: ShippingRow, reserved: boolean): Promise<{ error: unknown } | null> {
  try {
    await whGesture("shipping/reserve", { opKey: newOpKey("em"), unitId, channel: row.channel, lineRef: row.lineRef });
    return null;
  } catch (error) {
    return reserved ? null : { error };
  }
}
