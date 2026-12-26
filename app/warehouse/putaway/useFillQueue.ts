"use client";

import { useCallback, useEffect, useReducer, useRef } from "react";
import type { RelocateResult } from "@/lib/warehouse/putaway";
import type { LocationSummary, UnitSummary } from "@/lib/warehouse/types";
import type { ScanResolution } from "@/lib/warehouse/units";
import { isWhError, newOpKey, whGet, whPost, SCAN_TIMEOUT_MS, STOCK_CHANGED_EVENT } from "../_lib/api";
import { FillQueueCore, restore, type FillItem, type UnitBrief } from "./fillQueueCore";

export type { FillItem } from "./fillQueueCore";

/** « Remplir un niveau » at scanner speed: React side of FillQueueCore (the queue, its rules and its tests live there). */

const STORE = "warehouse.fill.v1";

class Refused extends Error {}

const brief = (u: UnitSummary): UnitBrief => ({ id: u.id, shortRef: u.shortRef, itemName: u.itemName, itemBrand: u.itemBrand, itemSizeLabel: u.itemSizeLabel, itemImageUrl: u.itemImageUrl });

export function useFillQueue(opts: { enabled: boolean; onFailed: (item: FillItem) => void }) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const levels = useRef(new Map<string, LocationSummary>());
  const onFailed = useRef(opts.onFailed);
  onFailed.current = opts.onFailed;

  const resolveLevel = useCallback(async (code: string): Promise<LocationSummary> => {
    const known = levels.current.get(code);
    if (known) return known;
    const res = await whGet<ScanResolution>("scan", { code }, { timeoutMs: SCAN_TIMEOUT_MS });
    if (res.kind !== "LOCATION") throw new Refused(`${code} n'est pas un emplacement connu.`);
    const loc = res.location;
    if (loc.kind === "CART" || loc.kind === "RECEIVING" || !loc.holdsUnits) throw new Refused(`${loc.shortCode} n'est pas un niveau de rayon.`);
    levels.current.set(code, loc);
    return loc;
  }, []);

  const core = useRef<FillQueueCore | null>(null);
  if (core.current === null) {
    core.current = new FillQueueCore(
      {
        async send(item) {
          if (item.kind === "LEVEL") {
            const loc = await resolveLevel(item.code);
            return { levelShort: loc.shortCode, text: `niveau ouvert (${loc.occupiedCount} déjà enregistrée${loc.occupiedCount > 1 ? "s" : ""})` };
          }
          if (!item.levelCode) throw new Refused("Aucun niveau scanné avant cette paire.");
          const level = await resolveLevel(item.levelCode);
          let unitId = item.unitId;
          if (!unitId) {
            const res = await whGet<ScanResolution>("scan", { code: item.code }, { timeoutMs: SCAN_TIMEOUT_MS });
            if (res.kind !== "UNIT") throw new Refused(res.kind === "GTIN" ? "Code-barres de boîte : scannez l'étiquette de la paire (QR)." : "Ce code n'est pas l'étiquette d'une paire.");
            unitId = res.unit.id;
          }
          // Recorded where it stands: its putaway task closes and the place proposed elsewhere is given back.
          const r = await whPost<RelocateResult>(
            `units/${unitId}/relocate`,
            { opKey: item.key, toLocationId: level.id, reason: `Rangée en ${level.shortCode} (remplir un niveau)`, acceptProfileMismatch: true, acceptManualFull: true },
            { timeoutMs: 30_000 }
          );
          const over = "overCapacity" in r && r.overCapacity;
          return {
            unitId,
            unit: brief(r.unit),
            levelShort: level.shortCode,
            text: r.result === "ALREADY_THERE" ? `déjà enregistrée en ${level.shortCode}` : `rangée en ${level.shortCode}${over ? " · capacité dépassée" : ""}`,
          };
        },
        judge: (err) => (isWhError(err) && err.status === 401 ? "stop" : isWhError(err) && err.fateUnknown ? "retry" : "refuse"),
        save: (state) => {
          try {
            window.localStorage.setItem(STORE, JSON.stringify(state));
          } catch {
            /* storage full or blocked: the queue still works for this page */
          }
        },
        changed: () => rerender(),
        failed: (item) => onFailed.current(item),
        newKey: () => newOpKey("fil"),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => Date.now(),
      }
    );
  }
  const q = core.current;

  // Read after the first paint (the server page has no device storage): scans left by a previous page come back.
  useEffect(() => {
    try {
      q.load(restore(window.localStorage.getItem(STORE)));
    } catch {
      /* storage blocked: start empty */
    }
  }, [q]);

  const pump = useCallback(async () => {
    const sent = await q.pump();
    if (sent > 0) window.dispatchEvent(new Event(STOCK_CHANGED_EVENT));
  }, [q]);

  // Every new scan, and scans left by a previous page (reload, closed tab, server restart), leave at once.
  const waiting = q.counts.waiting;
  useEffect(() => {
    if (opts.enabled && waiting > 0) void pump();
  }, [opts.enabled, waiting, pump]);

  const levelShort = q.levelCode ? (levels.current.get(q.levelCode)?.shortCode ?? q.levelCode) : null;

  return {
    items: q.items,
    counts: q.counts,
    levelCode: q.levelCode,
    levelShort,
    offline: q.offline,
    stopped: q.stopped,
    enqueue: (code: string) => q.enqueue(code),
    closeLevel: () => q.closeLevel(),
    clearDone: () => q.clearDone(),
    resume: () => void q.resume().then((sent) => sent > 0 && window.dispatchEvent(new Event(STOCK_CHANGED_EVENT))),
  };
}
