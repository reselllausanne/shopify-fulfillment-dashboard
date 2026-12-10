/**
 * Purchases placed outside the buyer supervisor (admin route, host crons) but on the same
 * card. The supervisor counts its own spend per session (`session-spend.json`) and halts at
 * `STOCKX_BUYER_SPEND_CAP_CHF`; these are appended here so the cap covers the whole card:
 * supervisor spend + external spend since the session started.
 *
 * One JSON line per purchase in `.data/stockx-buyer/external-spend.jsonl`.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

export const EXTERNAL_SPEND_FILE = path.join(BUYER_DIR, "external-spend.jsonl");

export type ExternalSpend = {
  at: string;
  /** Who placed it: admin action name or cron. */
  source: string;
  orderRef: string | null;
  stockxOrderNumber: string | null;
  totalChf: number;
};

export async function recordExternalSpend(input: Omit<ExternalSpend, "at"> & { at?: string }, file = EXTERNAL_SPEND_FILE): Promise<void> {
  const total = Number(input.totalChf);
  if (!Number.isFinite(total) || total <= 0) return;
  const row: ExternalSpend = {
    at: input.at ?? new Date().toISOString(),
    source: String(input.source || "unknown").slice(0, 40),
    orderRef: input.orderRef ?? null,
    stockxOrderNumber: input.stockxOrderNumber ?? null,
    totalChf: Math.round(total * 100) / 100,
  };
  await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => undefined);
  await fs.appendFile(file, `${JSON.stringify(row)}\n`, "utf8").catch(() => undefined);
}

/** Pure: sum of rows at or after `sinceMs`. Malformed lines are skipped. */
export function sumExternalSpend(raw: string, sinceMs: number): { totalChf: number; count: number } {
  let totalChf = 0;
  let count = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Partial<ExternalSpend>;
      const at = Date.parse(String(row.at ?? ""));
      const total = Number(row.totalChf);
      if (!Number.isFinite(at) || at < sinceMs || !Number.isFinite(total) || total <= 0) continue;
      totalChf += total;
      count += 1;
    } catch {
      /* skip */
    }
  }
  return { totalChf: Math.round(totalChf * 100) / 100, count };
}

export async function sumExternalSpendSince(sinceMs: number, file = EXTERNAL_SPEND_FILE): Promise<{ totalChf: number; count: number }> {
  const raw = await fs.readFile(file, "utf8").catch(() => "");
  return sumExternalSpend(raw, sinceMs);
}

/** Bought items of an admin/cron batch → one row each. Never throws. */
export async function recordExternalSpendFromItems(
  source: string,
  items: Array<{ orderName?: string | null; result?: { kind?: string; totalChf?: number | null; stockxOrderNumber?: string | null } | null }>
): Promise<number> {
  let n = 0;
  for (const it of items) {
    const r = it.result;
    if (!r || r.kind !== "easy_buy") continue;
    await recordExternalSpend({ source, orderRef: it.orderName ?? null, stockxOrderNumber: r.stockxOrderNumber ?? null, totalChf: Number(r.totalChf) });
    n += 1;
  }
  return n;
}
