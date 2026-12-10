import { NextResponse } from "next/server";
import type { PackingSessionEntry, PackingStation, PackingUnitRef } from "./types";

/** Reading what a station sends; shared by the carton routes. */

export const NO_STORE = { "Cache-Control": "no-store" } as const;

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/** The table is missing (migration not applied): the screens fall back to their browser copy. */
export const unavailable = () => json({ ok: false, available: false, error: "Cartons partagés non installés sur cette base : carton gardé dans ce navigateur." }, 503);

const text = (v: unknown, max: number): string => String(v ?? "").trim().slice(0, max);

export function readStation(raw: unknown): PackingStation | null {
  const s = (raw ?? {}) as { id?: unknown; label?: unknown };
  const id = text(s.id, 80);
  if (!id) return null;
  return { id, label: text(s.label, 80) || id };
}

/** An entry as the screens store it: only what identifies the pair is required; the rest is kept as sent, minus what only the server sets. */
export function readEntry(raw: unknown): PackingSessionEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const e = { ...(raw as Record<string, unknown>) };
  const lineId = text(e.lineId, 200);
  const orderDbId = text(e.galaxusOrderDbId, 200);
  const unitIndex = Number(e.unitIndex);
  if (!lineId || !orderDbId || !Number.isInteger(unitIndex) || unitIndex < 0) return null;
  delete e.serverId;
  delete e.station;
  delete e.stationLabel;
  const entry = { ...e, lineId, galaxusOrderDbId: orderDbId, unitIndex } as unknown as PackingSessionEntry;
  return JSON.stringify(entry).length > 16_000 ? null : entry;
}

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
