import { zurichParts } from "@/lib/alerts/time";
import { normalizeGtin, normalizeSize, normalizeText } from "@/lib/priceObservations/normalize";
import { slaCause } from "@/lib/stockxBuyer/slaAlert";
import type { GoatAsk } from "@/lib/stockxBuyer/goatWatch";
import { ELSEWHERE_PAID_PER_PASS } from "@/lib/unbuyableRefund/elsewhere";
import { whereToBuyKey } from "./buyElsewhereStore";
import { goatKeyOf } from "./elsewhereTag";
import type { TodoUnit } from "./todo";

/**
 * The tags of « À acheter » (lib/orderbook/elsewhereTag.ts) filled in the background, so they are there when the
 * list is opened. Every 30 minutes, 08:00–20:00 in Zurich, inside the ops background worker: the pairs to buy or
 * to rebuy that StockX cannot supply (its buy was cancelled, or the buyer's last word is too expensive, no seller,
 * not on StockX), oldest order first. For each: its lowest GOAT ask (once a day per pair), then the shops of the
 * world (searchElsewhere: the stored search of the last 48 h, else a paid SerpAPI search, 3 at most per pass).
 * Nothing is ever bought.
 *
 *   on by default      ELSEWHERE_FILL=0 stops it
 */

export const FILL_START_HOUR = 8;
export const FILL_END_HOUR = 20;
export const FILL_TICK_MS = 30 * 60_000;
/** A pair's GOAT ask is asked again after this (pckt: two calls of 0.4 credit). */
export const GOAT_RECHECK_MS = 24 * 3_600_000;
/** GOAT lookups per pass; the others wait for the next pass. */
export const GOAT_PER_PASS = 30;
/** This many GOAT failures and no success in a pass: no more GOAT lookups in it. */
export const GOAT_FAILS_TO_STOP = 3;
/** A paid search that stored nothing (no listing at all) is not paid again before this, in this process. */
const PAID_MEMO_MS = 48 * 3_600_000;

export function fillEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "off", "false", "no"].includes(String(env.ELSEWHERE_FILL ?? "").trim().toLowerCase());
}

/** Pure: 08:00–20:00 in Zurich. */
export function inFillHours(now: Date): boolean {
  const h = zurichParts(now).hour;
  return h >= FILL_START_HOUR && h < FILL_END_HOUR;
}

const NOT_STOCKX_CODES = new Set(["too_expensive", "no_sellers", "not_stockx"]);

/** Pure: StockX is no way to get this pair: its buy was cancelled, or the buyer says too expensive / no seller / not on StockX. */
export function stockxNotAnOption(u: Pick<TodoUnit, "issue" | "task" | "stockx">): boolean {
  if (u.issue.kind === "SUPPLIER_CANCELLED" || u.stockx?.word === "CANCELLED") return true;
  const last = u.task?.history[0];
  const cause = last ? slaCause(last.status, last.code) : null;
  if (cause === "margin" || cause === "oos" || cause === "not_stockx") return true;
  return NOT_STOCKX_CODES.has(String(u.task?.code ?? "").replace(/^rebuy_/, ""));
}

/**
 * Pure: who is looked up first. Cancelled StockX buys (a customer already told), then too expensive / no seller,
 * then "not on StockX" (often our own stock, e.g. Alo Yoga): the 3 paid searches of a pass go to the first ones.
 */
function fillRank(u: Pick<TodoUnit, "issue" | "task" | "stockx">): number {
  if (u.issue.kind === "SUPPLIER_CANCELLED" || u.stockx?.word === "CANCELLED") return 0;
  const last = u.task?.history[0];
  const cause = last ? slaCause(last.status, last.code) : null;
  const code = String(u.task?.code ?? "").replace(/^rebuy_/, "");
  return cause === "not_stockx" || code === "not_stockx" ? 2 : 1;
}

/** Pure: the units the fill looks for, cancelled buys first, then oldest order first. */
export function pickCandidates(units: TodoUnit[]): TodoUnit[] {
  return units
    .filter((u) => (u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED") && stockxNotAnOption(u))
    .sort((a, b) => fillRank(a) - fillRank(b) || a.orderedAt.localeCompare(b.orderedAt));
}

export type FillDeps = {
  units: () => Promise<TodoUnit[]>;
  /** The GOAT keys asked since then. */
  goatFresh: (since: Date) => Promise<Set<string>>;
  /** Look the pair up on GOAT and keep the answer. "skipped": no style id or size to ask with (no call made). */
  goat: (u: TodoUnit, key: string) => Promise<"checked" | "skipped" | "failed">;
  /** searchElsewhere: null when nothing stored and no paid search allowed. */
  search: (u: TodoUnit, allowPaid: boolean) => Promise<{ paid: boolean } | null>;
};

export type FillReport = { at: string; candidates: number; goatChecked: number; goatFailed: number; paid: number; errors: string[] };

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const who = (u: TodoUnit) => `${u.orderRef} ${u.productName}${u.sizeLabel ? ` ${u.sizeLabel}` : ""}`;

/** One pass. `paidMemo`: key → when a paid search was made by this process (kept across passes by the loop). */
export async function runFillPass(deps: FillDeps, opts: { now?: Date; goatMax?: number; paidMax?: number; paidMemo?: Map<string, number> } = {}): Promise<FillReport> {
  const now = opts.now ?? new Date();
  const memo = opts.paidMemo ?? new Map<string, number>();
  const units = pickCandidates(await deps.units());
  const report: FillReport = { at: now.toISOString(), candidates: units.length, goatChecked: 0, goatFailed: 0, paid: 0, errors: [] };
  if (!units.length) return report;

  // GOAT: one lookup per pair, once a day; when the memory cannot be read, none this pass (never every pair again).
  const fresh = await deps.goatFresh(new Date(now.getTime() - GOAT_RECHECK_MS)).catch((err: unknown) => {
    report.errors.push(`GOAT : mémoire illisible (${msg(err)})`);
    return null;
  });
  if (fresh) {
    const goatMax = opts.goatMax ?? GOAT_PER_PASS;
    const asked = new Set<string>();
    for (const u of units) {
      if (report.goatChecked + report.goatFailed >= goatMax) break;
      // Nothing works (GOAT down, or its answers cannot be kept): stop paying for lookups this pass.
      if (report.goatChecked === 0 && report.goatFailed >= GOAT_FAILS_TO_STOP) {
        report.errors.push(`GOAT : ${report.goatFailed} échecs de suite, arrêt pour ce passage`);
        break;
      }
      const key = goatKeyOf(u);
      if (!key || fresh.has(key) || asked.has(key)) continue;
      asked.add(key);
      try {
        const r = await deps.goat(u, key);
        if (r === "checked") report.goatChecked += 1;
        else if (r === "failed") report.goatFailed += 1;
      } catch (err) {
        report.goatFailed += 1;
        report.errors.push(`GOAT ${who(u)} : ${msg(err)}`);
      }
    }
  }

  // The shops: the stored search answers for free; a new one is paid, at most `paidMax` per pass.
  let paidLeft = opts.paidMax ?? ELSEWHERE_PAID_PER_PASS;
  const searched = new Set<string>();
  for (const u of units) {
    if (paidLeft <= 0) break;
    const key = whereToBuyKey({ gtin: u.gtin, name: u.productName, size: u.sizeLabel });
    const paidAt = memo.get(key);
    if (searched.has(key) || (paidAt != null && now.getTime() - paidAt < PAID_MEMO_MS)) continue;
    searched.add(key);
    try {
      const r = await deps.search(u, true);
      if (r?.paid) {
        paidLeft -= 1;
        report.paid += 1;
        memo.set(key, now.getTime());
      }
    } catch (err) {
      report.errors.push(`boutiques ${who(u)} : ${msg(err)}`);
    }
  }
  return report;
}

/** Pure: the style id and the EU size to ask GOAT with: the StockX catalogue first, else the unit's own sku and size. */
export function goatQuery(u: Pick<TodoUnit, "sku" | "sizeLabel" | "productName">, variant: { supplierSku: string | null; sizeRaw: string | null } | null, sizeFromName: (name: string) => string | null): { styleId: string; sizeEU: string } | null {
  const ownSku = /^[a-z]{2,4}_/i.test(String(u.sku ?? "")) ? "" : String(u.sku ?? "").trim();
  // "IH4387-45 1/3": the sku ends with the size as the shop writes it.
  const ownStyle = u.sizeLabel && ownSku.endsWith(`-${u.sizeLabel}`) ? ownSku.slice(0, -(u.sizeLabel.length + 1)) : ownSku;
  // "GY3599/100008790", "687995WIC939061/687995WIDN59061": the first reference is the style id.
  const first = (s: string | null | undefined) => (String(s ?? "").split("/")[0] ?? "").trim();
  const styleId = first(variant?.supplierSku) || first(ownStyle);
  const sizeEU = u.sizeLabel?.trim() || variant?.sizeRaw?.trim() || sizeFromName(u.productName) || "";
  return styleId && sizeEU ? { styleId, sizeEU } : null;
}

/** The real dependencies: the to-do list, the price observations, pckt's GOAT catalogue, SerpAPI. */
export function liveFillDeps(): FillDeps {
  return {
    units: async () => {
      const [{ prisma }, { buildTodo }] = await Promise.all([import("@/app/lib/prisma"), import("./todo")]);
      return (await buildTodo(prisma, new Date(), { elsewhere: false })).units;
    },
    goatFresh: async (since) => {
      const [{ prisma }, { readGoatSeen }] = await Promise.all([import("@/app/lib/prisma"), import("./elsewhereTag")]);
      return new Set((await readGoatSeen(prisma, since)).keys());
    },
    goat: async (u, key) => {
      const [{ prisma }, { lookupGoatAsk, goatUrl }, { recordPriceObservations }, { sizeFromName }] = await Promise.all([
        import("@/app/lib/prisma"),
        import("@/lib/stockxBuyer/goatWatch"),
        import("@/lib/priceObservations/store"),
        import("./buyElsewhere"),
      ]);
      const gtin = normalizeGtin(u.gtin);
      const forms = gtin ? [...new Set([String(u.gtin).trim(), gtin, gtin.replace(/^0/, "")])] : [];
      const variant = forms.length
        ? await prisma.supplierVariant.findFirst({ where: { gtin: { in: forms }, supplierVariantId: { startsWith: "stx_" } }, select: { supplierSku: true, sizeRaw: true } })
        : null;
      const q = goatQuery(u, variant, sizeFromName);
      if (!q) return "skipped";
      const a: GoatAsk = await lookupGoatAsk({ sku: q.styleId, sizeEU: q.sizeEU, title: u.productName });
      if (a.kind === "failed") return "failed";
      if (a.kind === "none" && (a.reason === "no_sku" || a.reason === "no_us_size")) return "skipped";
      const at = new Date();
      await recordPriceObservations(prisma, [
        {
          gtin,
          sku: normalizeText(q.styleId, 64),
          size: normalizeSize(q.sizeEU),
          title: normalizeText(a.product ?? u.productName, 200),
          sourceKind: "goat",
          sourceName: "GOAT",
          url: a.url ?? goatUrl(a.slug, q.styleId),
          price: a.kind === "ask" ? a.askUsd : null,
          currency: "USD",
          inStock: a.kind === "ask" ? true : a.reason === "no_ask" ? false : null,
          observedAt: at,
          observedBy: "elsewhere-fill",
          notes: a.kind === "ask" ? null : a.reason,
          details: { goat: 1, key, styleId: q.styleId, sizeUs: a.sizeUs ?? null, slug: a.slug ?? null },
        },
      ]);
      return "checked";
    },
    search: async (u, allowPaid) => {
      const { searchElsewhere } = await import("@/lib/unbuyableRefund/elsewhere");
      const r = await searchElsewhere({ gtin: u.gtin, name: u.productName, size: u.sizeLabel, sku: u.sku }, allowPaid, { observedBy: "elsewhere-fill" });
      return r ? { paid: r.paid } : null;
    },
  };
}

export function startElsewhereFillLoop(): void {
  if (!fillEnabled()) {
    console.info("[elsewhere-fill] off (ELSEWHERE_FILL=0)");
    return;
  }
  const deps = liveFillDeps();
  const paidMemo = new Map<string, number>();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (inFillHours(new Date())) {
        const r = await runFillPass(deps, { paidMemo });
        console.info("[elsewhere-fill] pass", { candidates: r.candidates, goatChecked: r.goatChecked, goatFailed: r.goatFailed, paid: r.paid, errors: r.errors.length });
        for (const e of r.errors.slice(0, 10)) console.warn("[elsewhere-fill]", e);
      }
    } catch (err) {
      console.error("[elsewhere-fill] pass failed", msg(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), FILL_TICK_MS).unref?.();
    }
  };
  console.info("[elsewhere-fill] loop start");
  // After the unbuyable-refund pass (2 min): its paid searches are stored first, and reused here.
  setTimeout(() => void tick(), 7 * 60_000).unref?.();
}
