import { prisma } from "@/app/lib/prisma";
import { zurichParts } from "@/lib/alerts/time";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { SAV_SELF_DECIDE_MAX_CHF } from "./rules";

/**
 * What the SAV decided alone, read by Théo afterwards (2026-12-26): she settles every case up to
 * SAV_SELF_DECIDE_MAX_CHF per order without asking, and he reads the list once a week to correct the trend, not the
 * case. The list is /sav/decisions; a push on Monday morning says the totals and opens it. Read only.
 */

export type DecisionRow = {
  id: string;
  orderName: string;
  mode: string;
  label: string;
  amount: number;
  currency: string;
  note: string | null;
  status: string;
  error: string | null;
  createdAt: string;
};

export type WeeklySummary = {
  count: number;
  refunded: number;
  failed: number;
  byMode: { mode: string; label: string; count: number; amount: number }[];
};

export const MODE_LABEL: Record<string, string> = {
  CANCEL_ORDER: "Commande annulée",
  CANCEL_LINE: "Article annulé",
  GESTURE: "Geste commercial",
  REFUND_SHIPPING: "Livraison remboursée",
  ADDRESS_CHANGE: "Adresse changée",
  RETURN_CARD: "Retour remboursé",
  RETURN_STORE_CREDIT: "Retour en avoir",
  RETURN_CREDIT_BONUS: "Bonus avoir",
  RETURN_REFUSE: "Retour refusé",
  EXCHANGE_OFFER: "Différence d'échange offerte",
};
export const modeLabel = (mode: string): string => MODE_LABEL[mode] ?? mode;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pure. Amounts count only what was done; a failed action is counted apart. */
export function summarize(rows: Pick<DecisionRow, "mode" | "amount" | "status">[]): WeeklySummary {
  const by = new Map<string, { count: number; amount: number }>();
  let refunded = 0;
  let count = 0;
  for (const r of rows) {
    if (r.status !== "DONE") continue;
    count += 1;
    refunded += r.amount;
    const e = by.get(r.mode) ?? { count: 0, amount: 0 };
    by.set(r.mode, { count: e.count + 1, amount: e.amount + r.amount });
  }
  return {
    count,
    refunded: round2(refunded),
    failed: rows.filter((r) => r.status === "FAILED").length,
    byMode: [...by.entries()].map(([mode, v]) => ({ mode, label: modeLabel(mode), count: v.count, amount: round2(v.amount) })).sort((a, b) => b.amount - a.amount || b.count - a.count),
  };
}

export async function loadSavDecisions(days = 7, now: Date = new Date()): Promise<{ days: number; limit: number; rows: DecisionRow[]; summary: WeeklySummary; openQuestions: number }> {
  const span = Math.min(Math.max(Math.floor(days) || 7, 1), 90);
  const since = new Date(now.getTime() - span * 86_400_000);
  const [found, exchanges, openQuestions] = await Promise.all([
    prisma.savAction.findMany({ where: { by: "sav", createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 500 }),
    prisma.marketplaceReturn.findMany({
      where: { platform: "shopify", updatedAt: { gte: since }, rawJson: { path: ["customerExchange", "offerChosen"], equals: true } },
      select: { id: true, externalOrderId: true, productTitle: true, currency: true, rawJson: true },
      take: 500,
    }),
    prisma.savRequest.count({ where: { status: "OPEN" } }),
  ]);
  const actions: DecisionRow[] = found.map((r) => ({
    id: r.id,
    orderName: r.orderName,
    mode: r.mode,
    label: modeLabel(r.mode),
    amount: r.amount === null ? 0 : Number(r.amount.toString()),
    currency: r.currency ?? "CHF",
    note: r.note,
    status: r.status,
    error: r.error,
    createdAt: r.createdAt.toISOString(),
  }));
  const rows = [...actions, ...exchanges.flatMap((r) => offeredExchange(r, since) ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { days: span, limit: SAV_SELF_DECIDE_MAX_CHF, rows, summary: summarize(rows), openQuestions };
}

/** Pure: a price difference the SAV chose to offer on an exchange. The ones the rule offers (under 20) are not hers. */
export function offeredExchange(row: { id: string; externalOrderId: string; productTitle: string | null; currency: string | null; rawJson: unknown }, since: Date): DecisionRow | null {
  const ex = ((row.rawJson ?? {}) as { customerExchange?: Record<string, unknown> }).customerExchange ?? {};
  const at = new Date(String(ex.at ?? ""));
  // What it really costs us above what the customer paid and pays, when known: +282 on the site can be 30 for us.
  const real = typeof ex.realExtra === "number" ? Math.max(0, ex.realExtra - Number(ex.priceDifferenceDue ?? 0)) : null;
  const amount = real ?? Number(ex.priceOffered ?? 0);
  if (ex.offerChosen !== true || ex.by !== "SAV" || ex.state === "cancelled" || !(amount > 0) || !(at.getTime() >= since.getTime())) return null;
  return { id: `exchange:${row.id}`, orderName: row.externalOrderId, mode: "EXCHANGE_OFFER", label: modeLabel("EXCHANGE_OFFER"), amount: round2(amount), currency: row.currency ?? "CHF", note: row.productTitle, status: "DONE", error: null, createdAt: at.toISOString() };
}

/** Pure: the Monday push. Null when nothing happened: no message for an empty week. */
export function weeklyMessage(summary: WeeklySummary): { title: string; message: string } | null {
  if (!summary.count && !summary.failed) return null;
  const parts = summary.byMode.map((m) => `${m.count} × ${m.label.toLowerCase()}${m.amount > 0 ? ` (${m.amount.toFixed(0)} CHF)` : ""}`);
  return {
    title: `SAV, 7 derniers jours : ${summary.refunded.toFixed(0)} CHF rendus ou offerts`,
    message: [parts.join(", ") || "Rien de fait.", summary.failed ? `${summary.failed} action${summary.failed > 1 ? "s" : ""} pas aboutie${summary.failed > 1 ? "s" : ""}.` : ""].filter(Boolean).join("\n"),
  };
}

/** Monday, 8:00 to 12:00 in Zurich. Pure. */
export function weeklyDue(now: Date): string | null {
  const z = zurichParts(now);
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", weekday: "short" }).format(now);
  return weekday === "Mon" && z.hour >= 8 && z.hour < 12 ? z.ymd : null;
}

const TICK_MS = 30 * 60_000;

/** From inside the background worker (scripts/workers/opsBackgroundWorker.ts). SAV_WEEKLY=off stops it. */
export function startSavWeeklyLoop(): void {
  if (String(process.env.SAV_WEEKLY ?? "").trim().toLowerCase() === "off") {
    console.info("[sav-weekly] off (SAV_WEEKLY=off)");
    return;
  }
  const tick = async () => {
    try {
      const day = weeklyDue(new Date());
      if (!day) return;
      const text = weeklyMessage((await loadSavDecisions(7)).summary);
      if (!text) return;
      const raw = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
      const base = !raw || /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      await notifyNtfy({ ...text, tags: ["clipboard"], dedupeKey: `sav-weekly:${day}`, dedupeTtlMs: 6 * 86_400_000, ...(base ? { click: `${base}/sav/decisions` } : {}) });
    } catch (err) {
      console.error("[sav-weekly]", err instanceof Error ? err.message : String(err));
    }
  };
  console.info("[sav-weekly] loop start");
  setTimeout(() => void tick(), 240_000).unref?.();
  setInterval(() => void tick(), TICK_MS).unref?.();
}
