import { BUYER_DIR, readJson } from "@/lib/stockxBuyer/ledger";
import path from "node:path";

/** Data-volume file. Keys are Galaxus order ids, values are all-in CHF caps. */
export const LINE_CAPS_FILE = path.join(BUYER_DIR, "line-caps.json");

/** Pure: `{ "210422089": 260 }` → map. Bad values are dropped. */
export function parseLineCaps(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const id = k.trim();
    const n = typeof v === "number" ? v : Number(v);
    if (!id || !Number.isFinite(n) || n <= 0) continue;
    out.set(id, n);
  }
  return out;
}

/**
 * A previous margin refusal may be retried under an explicit line cap.
 * A refusal because the live price was already over that cap stays blocked.
 */
export function lineCapBypassesBlock(
  status: string | null | undefined,
  reason: string | null | undefined,
  hasCap: boolean
): boolean {
  if (!hasCap) return false;
  if (status === "too_expensive" && (reason === "margin_abort" || reason === "margin" || reason === "goat_cheaper")) return true;
  return status === "needs_review" && reason === "payment_declined";
}

export async function readLineCaps(file = LINE_CAPS_FILE): Promise<Map<string, number>> {
  const raw = await readJson<unknown>(file, {});
  return parseLineCaps(raw);
}
