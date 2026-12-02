import { readFile } from "node:fs/promises";
import path from "node:path";
import { BUYER_DIR, readJson } from "@/lib/stockxBuyer/ledger";

/** Data-volume list. These lines are bought even when the order is warehouse delivery. */
export const LINE_OVERRIDES_FILE = path.join(BUYER_DIR, "line-overrides.json");

export type LineOverride = {
  lineId?: string;
  orderId?: string;
  gtin?: string;
  capChf: number;
  /** Buy at most this many units of the line. Omit = every missing unit. */
  maxUnits?: number;
};

export function gtinKey(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** Pure: array of { lineId?, orderId?, gtin?, capChf, maxUnits? }. Bad rows are dropped. */
export function parseLineOverrides(raw: unknown): LineOverride[] {
  if (!Array.isArray(raw)) return [];
  const out: LineOverride[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    const cap = typeof rec.capChf === "number" ? rec.capChf : Number(rec.capChf);
    const lineId = String(rec.lineId ?? "").trim();
    const orderId = String(rec.orderId ?? "").trim();
    const gtin = gtinKey(String(rec.gtin ?? ""));
    if (!Number.isFinite(cap) || cap <= 0) continue;
    if (!lineId && !(orderId && gtin)) continue;
    const maxRaw = rec.maxUnits;
    const maxUnits = maxRaw == null || maxRaw === "" ? undefined : Math.floor(Number(maxRaw));
    out.push({
      lineId: lineId || undefined,
      orderId: orderId || undefined,
      gtin: gtin || undefined,
      capChf: cap,
      maxUnits: maxUnits != null && Number.isFinite(maxUnits) && maxUnits > 0 ? maxUnits : undefined,
    });
  }
  return out;
}

export function overrideMatches(
  ov: LineOverride,
  line: { lineId: string; galaxusOrderId: string; gtin: string | null }
): boolean {
  if (ov.lineId && ov.lineId === line.lineId) return true;
  if (ov.orderId && ov.gtin && ov.orderId === line.galaxusOrderId && ov.gtin === gtinKey(line.gtin)) return true;
  return false;
}

export function overrideForLine(
  overrides: readonly LineOverride[],
  line: { lineId: string; galaxusOrderId: string; gtin: string | null }
): LineOverride | undefined {
  return overrides.find((ov) => overrideMatches(ov, line));
}

/** A line override retries a previous margin or cap refusal immediately. */
export function overrideBypassesBlock(status?: string | null, reason?: string | null): boolean {
  if (status === "too_expensive" && (reason === "margin_abort" || reason === "margin" || reason === "cap")) return true;
  return status === "needs_review" && reason === "payment_declined";
}

export async function readLineOverrides(file = LINE_OVERRIDES_FILE): Promise<LineOverride[]> {
  try {
    const raw = await readFile(file, "utf8");
    return parseLineOverrides(JSON.parse(raw));
  } catch {
    return parseLineOverrides(await readJson<unknown>(file, []));
  }
}
