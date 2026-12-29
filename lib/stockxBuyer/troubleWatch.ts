import fs from "node:fs/promises";
import path from "node:path";
import { inAlertHours } from "@/lib/orderbook/goatOrderAlert";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import type { TodoUnit } from "@/lib/orderbook/todo";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

/**
 * A sold pair that will not be bought by itself rings the phone the same day, on both channels.
 *
 * On 2026-12-29, 55 single pairs were waiting, some since October: the buyer had refused them every three hours
 * (sold under the purchase price, no seller left, purchase cancelled by the seller and dearer since, blocked by a rule)
 * and no message ever said so for a Galaxus order. Every 20 minutes, 08:00–22:00 in Zurich, one message for all the
 * new ones; each pair rings once per reason. Lots of 4 and more are handled by hand and stay out. Nothing is bought here.
 *
 *   on by default      SALE_TROUBLE_WATCH=0 stops it
 */
export const TROUBLE_FILE = path.join(BUYER_DIR, "trouble-watch.json");
const TICK_MS = 20 * 60_000;
const HOUR = 3_600_000;
/** A pair nobody tried, or stuck for another reason, gets this long before it rings. */
export const FORGOTTEN_MS = 26 * HOUR;
/** The GOAT buyer and the next StockX try get this long before « too expensive » rings. */
export const REFUSED_MS = HOUR;
const LOT = 4;
const KEEP_MS = 90 * 24 * HOUR;

export type TroubleKind = "TOO_EXPENSIVE" | "NO_SELLER" | "FORGOTTEN";
export type TroubleUnit = Pick<TodoUnit, "id" | "channel" | "orderRef" | "lineRef" | "productName" | "sizeLabel" | "express" | "orderedAt" | "oversold"> & {
  issue: Pick<TodoUnit["issue"], "kind">;
  task: { code: string; reason: string; sellChf: number | null; bestBuyChf: number | null } | null;
};
export type Trouble = { key: string; unit: TroubleUnit; kind: TroubleKind; cancelled: boolean };
export type TroubleState = { at: string; told: Record<string, string> };

const TOO_EXPENSIVE = new Set(["margin", "margin_abort", "rebuy_too_expensive", "too_expensive", "cap"]);
const NO_SELLER = new Set(["oos_no_ask", "rebuy_oos_no_ask", "rebuy_sold_out", "rebuy_no_sellers", "no_sellers", "oos"]);
/** Bought at a supplier or by hand on Théo's word: nothing to decide. */
const HANDLED = /^(alo_|nike_dunk_user|dunk_khaki|held|card_|goat_cheaper)/;

/** Pure: the pairs that need a decision now. `quiet` = lines already waiting for another answer (Aubonne). */
export function troublesOf(units: readonly TroubleUnit[], now: number, quiet: ReadonlySet<string> = new Set()): Trouble[] {
  const perLine = new Map<string, number>();
  for (const u of units) perLine.set(u.lineRef, (perLine.get(u.lineRef) ?? 0) + 1);
  const out: Trouble[] = [];
  for (const u of units) {
    if (u.issue.kind !== "TO_BUY" && u.issue.kind !== "SUPPLIER_CANCELLED") continue;
    if (u.oversold || quiet.has(u.lineRef) || (perLine.get(u.lineRef) ?? 0) >= LOT) continue;
    const code = String(u.task?.code ?? "").replace(/^max_attempts:/, "");
    if (HANDLED.test(code)) continue;
    const age = now - new Date(u.orderedAt).getTime();
    const kind: TroubleKind | null = TOO_EXPENSIVE.has(code) ? "TOO_EXPENSIVE" : NO_SELLER.has(code) ? "NO_SELLER" : age >= FORGOTTEN_MS ? "FORGOTTEN" : null;
    if (!kind || age < REFUSED_MS) continue;
    out.push({ key: `${u.id}:${kind}`, unit: u, kind, cancelled: u.issue.kind === "SUPPLIER_CANCELLED" });
  }
  return out;
}

const WORDS: Record<string, string> = {
  abroad_by_hand: "livraison hors Suisse, à acheter à la main",
  size_conflict: "taille à vérifier",
  size_us_map: "taille introuvable sur StockX",
  no_size: "taille introuvable sur StockX",
  slug_unresolved: "produit introuvable sur StockX",
  no_slug: "produit introuvable sur StockX",
  non_stockx: "bloquée par une règle d'achat",
  not_stockx: "bloquée par une règle d'achat",
  never_tried: "jamais tentée par l'acheteur",
  paid_no_number: "un paiement a peut-être été fait, à vérifier sur StockX",
};
const ref = (u: TroubleUnit) => (u.channel === "SHOPIFY" ? u.orderRef : `Galaxus ${u.orderRef}`);
const chf = (n: number) => String(Math.round(n));

export function troubleLine(t: Trouble): string {
  const { unit: u, kind } = t;
  const size = u.sizeLabel && !u.productName.includes(`(${u.sizeLabel})`) ? ` ${u.sizeLabel}` : "";
  const sell = u.task?.sellChf;
  const buy = u.task?.bestBuyChf;
  const why =
    kind === "TOO_EXPENSIVE"
      ? `trop chère${sell && buy ? ` (vendue ${chf(sell)}, StockX ${chf(buy)})` : sell ? ` (vendue ${chf(sell)})` : ""}`
      : kind === "NO_SELLER"
        ? "plus aucun vendeur sur StockX"
        : `pas commandée${u.task ? ` : ${WORDS[u.task.code] ?? u.task.reason}` : ""}`;
  return `${ref(u)} ${u.productName.slice(0, 48)}${size}${u.express ? " (express)" : ""} : ${why}${t.cancelled ? ", le premier achat a été annulé" : ""}`;
}

/** Pure: one message for all the new ones. */
export function troubleMessage(list: readonly Trouble[]): NtfyMessage {
  const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
  const shown = list.slice(0, 10).map((t) => `• ${troubleLine(t)}`);
  if (list.length > shown.length) shown.push(`+${list.length - shown.length} autres`);
  return {
    title: list.length > 1 ? `${list.length} ventes à décider` : `Vente à décider : ${ref(list[0]!.unit)}`,
    message: `${shown.join("\n")}\nAcheter quand même, ailleurs, ou rembourser.`,
    priority: "high",
    tags: ["warning"],
    retriedByCaller: true,
    ...(base ? { click: `${base}/ops/a-traiter` } : {}),
  };
}

export type TroubleDeps = {
  units: () => Promise<TroubleUnit[]>;
  /** Lines waiting for an answer about Aubonne. */
  quiet: () => Promise<Set<string>>;
  read: () => Promise<TroubleState | null>;
  write: (s: TroubleState) => Promise<void>;
  notify: (m: NtfyMessage) => Promise<boolean>;
};

/** One pass. The very first one only records what already waits (Théo has that list); a message that did not leave is tried again. */
export async function runTroubleWatch(deps: TroubleDeps, now = Date.now()): Promise<{ open: number; told: number; first: boolean }> {
  const [units, quiet, state] = await Promise.all([deps.units(), deps.quiet(), deps.read()]);
  const open = troublesOf(units, now, quiet);
  const told: Record<string, string> = {};
  for (const [k, at] of Object.entries(state?.told ?? {})) if (now - new Date(at).getTime() < KEEP_MS) told[k] = at;
  const fresh = open.filter((t) => !told[t.key]);
  const at = new Date(now).toISOString();
  if (fresh.length && state && !(await deps.notify(troubleMessage(fresh)))) return { open: open.length, told: 0, first: false };
  for (const t of fresh) told[t.key] = at;
  if (fresh.length || !state) await deps.write({ at, told });
  return { open: open.length, told: state ? fresh.length : 0, first: !state };
}

function liveDeps(): TroubleDeps {
  return {
    units: async () => {
      const [{ prisma }, { buildTodo }] = await Promise.all([import("@/app/lib/prisma"), import("@/lib/orderbook/todo")]);
      const r = await buildTodo(prisma, new Date(), { elsewhere: false });
      // Without the buyer's verdicts every pair would look forgotten.
      if (r.warnings.length && r.units.every((u) => !u.task)) throw new Error(r.warnings[0]);
      return r.units;
    },
    quiet: async () => {
      const { pendingWaitUntil, readShelfChecks } = await import("@/lib/aubonne/shelfStore");
      return new Set(Object.values(await readShelfChecks()).filter((c) => pendingWaitUntil(c)).map((c) => c.lineId));
    },
    read: () => fs.readFile(TROUBLE_FILE, "utf8").then((s) => JSON.parse(s) as TroubleState, () => null),
    write: async (s) => {
      await fs.mkdir(path.dirname(TROUBLE_FILE), { recursive: true });
      await fs.writeFile(`${TROUBLE_FILE}.tmp`, JSON.stringify(s), "utf8");
      await fs.rename(`${TROUBLE_FILE}.tmp`, TROUBLE_FILE);
    },
    notify: async (m) => (await import("@/lib/notify/ntfy")).notifyNtfy(m),
  };
}

export function startTroubleWatchLoop(): void {
  if (["0", "off", "false", "no"].includes(String(process.env.SALE_TROUBLE_WATCH ?? "").trim().toLowerCase())) {
    console.info("[sale-trouble] off (SALE_TROUBLE_WATCH=0)");
    return;
  }
  const deps = liveDeps();
  const tick = async () => {
    try {
      if (inAlertHours(new Date())) {
        const r = await runTroubleWatch(deps);
        if (r.told || r.first) console.info("[sale-trouble] pass", r);
      }
    } catch (err) {
      console.error("[sale-trouble] pass failed", err instanceof Error ? err.message : err);
    } finally {
      setTimeout(() => void tick(), TICK_MS).unref?.();
    }
  };
  console.info("[sale-trouble] loop start");
  setTimeout(() => void tick(), 4 * 60_000).unref?.();
}
