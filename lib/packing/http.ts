import { NextResponse } from "next/server";
import { GALAXUS_BOX_CHANNEL, type CartonItem, type CartonKind, type PackingStation, type PackingUnitRef } from "./types";

/** Reading what a station sends; shared by the carton routes. */

export const NO_STORE = { "Cache-Control": "no-store" } as const;

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/** The table is missing (migration not applied): the screens fall back to their browser copy. */
export const unavailable = () => json({ ok: false, available: false, error: "Cartons partagés non installés sur cette base : carton gardé dans ce navigateur." }, 503);

const MAX_PAYLOAD = 24_000;

const text = (v: unknown, max: number): string => String(v ?? "").trim().slice(0, max);

export function readStation(raw: unknown): PackingStation | null {
  const s = (raw ?? {}) as { id?: unknown; label?: unknown };
  const id = text(s.id, 80);
  if (!id) return null;
  return { id, label: text(s.label, 80) || id };
}

/**
 * A pair as the screens send it: the columns the server keeps (kind, channel, carton, order line, position, shelf
 * pair, label) and the entry itself as the payload, kept as sent minus what only the server sets. Only what
 * identifies the pair is required.
 */
export function readItem(raw: unknown): CartonItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind === "ORDER" ? "ORDER" : r.kind === "BOX" || r.kind === undefined ? "BOX" : null;
  const channel = text(r.channel, 80) || (kind === "BOX" ? GALAXUS_BOX_CHANNEL : "");
  const boxKey = text(r.boxKey, 200);
  const lineRef = text(r.lineRef, 200);
  const unitIndex = Number(r.unitIndex);
  if (!kind || !channel || !boxKey || !lineRef || !Number.isInteger(unitIndex) || unitIndex < 0) return null;
  const payload = r.payload && typeof r.payload === "object" && !Array.isArray(r.payload) ? { ...(r.payload as Record<string, unknown>) } : null;
  if (!payload) return null;
  delete payload.serverId;
  delete payload.station;
  delete payload.stationLabel;
  if (JSON.stringify(payload).length > MAX_PAYLOAD) return null;
  return {
    kind,
    channel,
    boxKey,
    boxLabel: text(r.boxLabel, 120) || boxKey,
    orderKey: text(r.orderKey, 200) || null,
    lineRef,
    unitIndex,
    unitId: text(r.unitId, 200) || null,
    labelCode: text(r.labelCode, 200) || null,
    payload,
  };
}

/** Which kind of carton a request is about (the list can be asked for one kind). */
export const readKind = (raw: unknown): CartonKind | null => (raw === "BOX" || raw === "ORDER" ? raw : null);

export function readRefs(raw: unknown): PackingUnitRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 500)
    .map((r) => {
      const x = (r ?? {}) as Record<string, unknown>;
      const ref: PackingUnitRef = {};
      // A row id names the pair on its own: a stale one must not fall back on the order line and hit a newer pair.
      if (text(x.id, 80)) ref.id = text(x.id, 80);
      else if (text(x.lineRef ?? x.lineId, 200)) {
        ref.lineRef = text(x.lineRef ?? x.lineId, 200);
        ref.unitIndex = Math.max(0, Math.floor(Number(x.unitIndex) || 0));
        if (text(x.channel, 80)) ref.channel = text(x.channel, 80);
      }
      return ref;
    })
    .filter((r) => r.id || r.lineRef);
}
