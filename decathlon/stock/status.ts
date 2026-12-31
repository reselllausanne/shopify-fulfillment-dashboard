import { prisma } from "@/app/lib/prisma";
import type { PayoutReport } from "@/decathlon/payout/check";
import { decathlonMirrorMode } from "./config";
import { EXCLUSIONS, type Exclusion } from "./plan";
import type { DecathlonPassReport } from "./run";

/** What the Decathlon page and the systems list show: read from the two rows the worker keeps, Mirakl is not called. */
export type DecathlonStatus = {
  mode: ReturnType<typeof decathlonMirrorMode>;
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  offers: number | null;
  pairs: number | null;
  /** Something a person must look at; empty when all is well. */
  problems: { ref: string | null; words: string }[];
  /** In stock but not on sale there, and why. */
  notSold: { words: string; offers: number; pairs: number }[];
  payout: Pick<PayoutReport, "at" | "balanceChf" | "lastTransfer" | "last30"> | null;
};

/** The offers list is read back every hour: an inactive offer said here is at most that old. */
export function statusFrom(input: {
  mode: DecathlonStatus["mode"];
  pass: { lastRunAt: string | null; lastOkAt: string | null; lastError: string | null; report: DecathlonPassReport | null } | null;
  payout: PayoutReport | null;
}): DecathlonStatus {
  const r = input.pass?.report ?? null;
  const p = input.payout;
  return {
    mode: input.mode,
    lastRunAt: input.pass?.lastRunAt ?? null,
    lastOkAt: input.pass?.lastOkAt ?? null,
    lastError: input.pass?.lastError ?? null,
    offers: r?.offers ?? null,
    pairs: r?.pairs ?? null,
    problems: [
      ...(p?.problems ?? []).map((x) => ({ ref: x.ref, words: x.words })),
      ...(r?.refused ?? []).map((x) => ({ ref: x.name, words: `Offre refusée par Decathlon : ${x.why}` })),
    ],
    notSold: Object.entries(r?.excluded ?? {})
      .map(([k, v]) => ({ words: EXCLUSIONS[k as Exclusion] ?? k, offers: v!.offers, pairs: v!.pairs }))
      .sort((a, b) => b.pairs - a.pairs),
    payout: p ? { at: p.at, balanceChf: p.balanceChf, lastTransfer: p.lastTransfer, last30: p.last30 } : null,
  };
}

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS"Z"'`;

export async function readDecathlonStatus(): Promise<DecathlonStatus> {
  const rows = await prisma.$queryRawUnsafe<{ id: string; lastRunAt: string | null; lastOkAt: string | null; lastError: string | null; report: any }[]>(
    `SELECT "id", to_char("lastRunAt", ${ISO}) AS "lastRunAt", to_char("lastOkAt", ${ISO}) AS "lastOkAt", "lastError", "report" FROM "WarehouseChannelStockMeta" WHERE "id" IN ('decathlon', 'decathlon-payout')`
  );
  const of = (id: string) => rows.find((r) => r.id === id) ?? null;
  return statusFrom({ mode: decathlonMirrorMode(), pass: of("decathlon"), payout: of("decathlon-payout")?.report ?? null });
}
