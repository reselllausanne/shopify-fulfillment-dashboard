import type { Prisma } from "@prisma/client";
import type { HistoryEntry } from "./types";

/** The history of a supplier order (JSON column), oldest first. Shared by the screens' writers and the reception. */

export function historyOf(raw: Prisma.JsonValue | null | undefined): HistoryEntry[] {
  return Array.isArray(raw) ? (raw as unknown as HistoryEntry[]) : [];
}

/** The history with one more step; the 200 most recent are kept. */
export function withEntry(raw: Prisma.JsonValue, entry: HistoryEntry): Prisma.InputJsonValue {
  return [...historyOf(raw), entry].slice(-200) as unknown as Prisma.InputJsonValue;
}

export const entry = (now: Date, by: string | null, action: string, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ at: now.toISOString(), by, action, ...extra });
