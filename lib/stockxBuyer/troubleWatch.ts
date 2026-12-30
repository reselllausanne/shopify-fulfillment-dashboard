import fs from "node:fs/promises";
import path from "node:path";
import { zurichParts } from "@/lib/alerts/time";
import type { Claim } from "@/lib/goat/claims";
import { inAlertHours } from "@/lib/orderbook/goatOrderAlert";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import type { TodoUnit } from "@/lib/orderbook/todo";
import { isNeverBuyStockx } from "@/lib/stockxAutoCheckout/neverBuyStockx";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

/**
 * The one voice about sold pairs that will not be bought by themselves, on both channels.
 *
 * Until 2026-12-30 eight different messages spoke of them (« en revue », « bloquée », « non rachetable », « pas achetée »,
 * the morning report…), each once, in the buyer's own codes: a message missed was a pair forgotten. Now:
 * - a new pair to decide rings once, the same day, with the reason and both prices;
 * - every morning one message lists all that still waits, and it comes back until the list is empty.
 * Every 20 minutes, 08:00–22:00 in Zurich. Lots of 4 and more are handled by hand: the morning list only counts them.
 * Nothing is bought here.
 *
 *   on by default      SALE_TROUBLE_WATCH=0 stops it
 */
export const TROUBLE_FILE = path.join(BUYER_DIR, "trouble-watch.json");
const TICK_MS = 20 * 60_000;
const HOUR = 3_600_000;
/** A pair nobody tried gets this long before it is said; an express one much less. */
export const FORGOTTEN_MS = 26 * HOUR;
const EXPRESS_FORGOTTEN_MS = 4 * HOUR;
/** The GOAT buyer and the next StockX try get this long before a refusal is said. */
export const REFUSED_MS = HOUR;
/** After a cancelled purchase the buyer looks for another seller by itself first. */
export const REBUY_MS = 3 * HOUR;
/** Older orders are only counted: they are in « À acheter », and hid the ones of the week. */
export const OLD_MS = 45 * 24 * HOUR;
const LOT = 4;
const KEEP_MS = 90 * 24 * HOUR;

export type TroubleKind = "TOO_EXPENSIVE" | "NO_SELLER" | "BY_HAND" | "FORGOTTEN";
type History = { at: string; code: string | null; detail: string | null; cheapestChf: number | null };
export type TroubleUnit = Pick<TodoUnit, "id" | "channel" | "orderRef" | "lineRef" | "productName" | "sizeLabel" | "express" | "orderedAt" | "oversold"> & {
  issue: Pick<TodoUnit["issue"], "kind">;
  gtin?: string | null;
  sku?: string | null;
  unitIndex?: number;
  supplier?: { cancelledAt: string | null };
  task: { code: string; reason: string; sellChf: number | null; bestBuyChf: number | null; history?: History[] } | null;
};
export type Trouble = { key: string; unit: TroubleUnit; kind: TroubleKind; cancelled: boolean; /** Why, in words; "" when the section says it. */ why: string; sellChf: number | null; buyChf: number | null; goat: string | null; old: boolean };
export type TroubleState = { at: string; told: Record<string, string>; /** Zurich day of the last morning list. */ listDay?: string };
type GoatClaim = Pick<Claim, "unitId" | "status" | "reason">;

const TOO_EXPENSIVE = new Set(["margin", "margin_abort", "too_expensive", "cap"]);
const NO_SELLER = new Set(["oos_no_ask", "sold_out", "no_sellers", "oos"]);
/** Bought at a supplier or by hand on Théo's word, or put aside: nothing to decide. */
const HANDLED = /^(alo_|dunk_khaki|held|manual_hold|card_|goat_cheaper)|_user_\d{4}/;
/** « À acheter à la main »: what the buyer cannot do, in words. */
const BY_HAND: Record<string, string> = {
  abroad_by_hand: "livraison à l'étranger",
  exchange_by_hand: "échange d'un client",
  size_conflict: "taille introuvable sur StockX",
  size_us_map: "taille introuvable sur StockX",
  size_grid: "taille introuvable sur StockX",
  no_size: "taille introuvable sur StockX",
  slug: "modèle introuvable sur StockX",
  slug_unresolved: "modèle introuvable sur StockX",
  no_slug: "modèle introuvable sur StockX",
  prebuy_dedupe: "peut-être déjà achetée, à vérifier avant",
  already_matched: "peut-être déjà achetée, à vérifier avant",
  paid_no_number: "peut-être déjà payée, à vérifier sur StockX",
  inflight_possible_buy: "peut-être déjà payée, à vérifier sur StockX",
  suspect_cheap: "prix StockX anormalement bas",
  user_manual: "tu as choisi de l'acheter toi-même",
  user_skip: "mise de côté à ta demande",
};
/** His own rules (neverBuyStockx.ts): the buyer leaves these alone on purpose. */
const RULES: Record<string, string> = {
  beanie_hat: "bonnet",
  underwear_socks: "chaussettes et sous-vêtements",
  flash_mcqueen_crocs: "Crocs McQueen",
  ugg_stock_managed: "UGG de notre stock",
  classic_ultra_mini: "UGG de notre stock",
  lowmel_sand_38_39: "UGG de notre stock",
  in_stock_fixed_price: "article de notre stock",
};
const UNTRIED = new Set(["", "never_tried", "pending", "warehouse_out_of_queue", "non_stockx", "not_stockx", "never_buy_stockx"]);

const bare = (code: string | null | undefined) => String(code ?? "").replace(/^rebuy_/, "");

/** Pure: the buyer's real last word. After a cancelled purchase it only says « rebuy pending », while its refusal is in the history. */
function lastWord(u: TroubleUnit): { code: string; seen: History | null } {
  const code = bare(u.task?.code);
  const since = u.supplier?.cancelledAt ? Date.parse(u.supplier.cancelledAt) : 0;
  const seen = (u.task?.history ?? []).find((h) => h.code && Date.parse(h.at) >= since) ?? null;
  return UNTRIED.has(code) && seen ? { code: bare(seen.code), seen } : { code, seen };
}

/** Pure: "sell 231.56 vs total 267.25", "cheapest STANDARD 269.40 vs…", "exp=n/a std=194.15": StockX's price. */
export function priceSeen(h: Pick<History, "detail" | "cheapestChf"> | null): number | null {
  if (!h) return null;
  if (h.cheapestChf) return h.cheapestChf;
  const m = /(?:\btotal |\bcheapest [A-Z]+ |\bstd=)([\d.]+)/.exec(h.detail ?? "");
  return m ? Number(m[1]) : null;
}

/** Pure: "à perte : 235 CHF tout compris pour…" → "GOAT 235"; another refusal of the GOAT buyer in its own words. */
function goatWords(c: GoatClaim | undefined): string | null {
  if (c?.status !== "refused" || !c.reason) return null;
  const loss = /^à perte : (\d+) CHF/.exec(c.reason);
  return loss ? `GOAT ${loss[1]}` : /ne répond pas|n'apparaît pas/.test(c.reason) ? "en vente sur GOAT, achat automatique raté" : null;
}

const stillToBuy = (u: TroubleUnit) => (u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED") && !u.oversold;

/** Pure: how many pieces of each order line are open. */
function piecesPerLine(units: readonly TroubleUnit[]): Map<string, number> {
  const n = new Map<string, number>();
  for (const u of units) n.set(u.lineRef, (n.get(u.lineRef) ?? 0) + 1);
  return n;
}

export type Lots = { lines: number; pieces: number };

/** Pure: what is left to buy of the lots `troublesOf` leaves out, counted so that the list never looks complete without them. */
export function lotsOf(units: readonly TroubleUnit[]): Lots {
  const perLine = piecesPerLine(units);
  const left = units.filter((u) => stillToBuy(u) && perLine.get(u.lineRef)! >= LOT);
  return { lines: new Set(left.map((u) => u.lineRef)).size, pieces: left.length };
}

/** Pure: the pairs that need a decision now, newest order first. `quiet` = lines already waiting for another answer (Aubonne). */
export function troublesOf(units: readonly TroubleUnit[], now: number, quiet: ReadonlySet<string> = new Set(), claims: readonly GoatClaim[] = []): Trouble[] {
  const perLine = piecesPerLine(units);
  const goat = new Map(claims.map((c) => [c.unitId, c]));
  const out: Trouble[] = [];
  for (const u of units) {
    if (!stillToBuy(u) || quiet.has(u.lineRef) || perLine.get(u.lineRef)! >= LOT) continue;
    const claim = goat.get(u.id);
    // On its way on GOAT: PayPal's link has its own message.
    if (claim && claim.status !== "refused") continue;
    const { code: word, seen } = lastWord(u);
    const gaveUp = word.startsWith("max_attempts:");
    const code = word.replace(/^max_attempts:/, "");
    if (HANDLED.test(code)) continue;
    const age = now - new Date(u.orderedAt).getTime();
    const cancelled = u.issue.kind === "SUPPLIER_CANCELLED";
    const cancelledAt = cancelled && u.supplier?.cancelledAt ? Date.parse(u.supplier.cancelledAt) : null;
    const rule = UNTRIED.has(code) || RULES[code] ? (RULES[code] ?? ruleOf(u)) : null;
    let kind: TroubleKind;
    let why = "";
    if (TOO_EXPENSIVE.has(code)) kind = "TOO_EXPENSIVE";
    else if (NO_SELLER.has(code)) kind = "NO_SELLER";
    else if (rule) [kind, why] = ["BY_HAND", `ta règle : ${rule}`];
    else if (BY_HAND[code] || gaveUp) [kind, why] = ["BY_HAND", BY_HAND[code] ?? "l'acheteur a échoué plusieurs fois"];
    else {
      if (age < (u.express ? EXPRESS_FORGOTTEN_MS : FORGOTTEN_MS) || (cancelledAt && now - cancelledAt < REBUY_MS)) continue;
      [kind, why] = ["FORGOTTEN", cancelled ? "achat annulé, aucun autre essai depuis" : "l'acheteur ne l'a jamais essayée"];
    }
    if (age < REFUSED_MS) continue;
    const priced = kind === "TOO_EXPENSIVE" || kind === "NO_SELLER";
    out.push({ key: `${u.id}:${kind}`, unit: u, kind, cancelled, why, sellChf: priced ? (u.task?.sellChf ?? null) : null, buyChf: kind === "TOO_EXPENSIVE" ? (u.task?.bestBuyChf ?? priceSeen(seen)) : null, goat: goatWords(claim), old: age >= OLD_MS });
  }
  return out.sort((a, b) => b.unit.orderedAt.localeCompare(a.unit.orderedAt));
}

function ruleOf(u: TroubleUnit): string | null {
  const r = isNeverBuyStockx({ title: u.productName, gtin: u.gtin, sku: u.sku }, { directDelivery: u.channel === "GALAXUS_DIRECT" });
  return r.blocked ? (RULES[r.label ?? ""] ?? "article jamais acheté sur StockX") : null;
}

/** Pure: a Galaxus pair the console calls « never tried » while the buyer's own file knows why (212288068, « bought by hand »). */
export function withOwnWord(units: readonly TroubleUnit[], own: Readonly<Record<string, { reason?: string | null } | undefined>>): TroubleUnit[] {
  return units.map((u) => {
    const reason = u.task && UNTRIED.has(bare(u.task.code)) ? own[`${u.lineRef}:${u.unitIndex ?? 0}`]?.reason : null;
    return reason ? { ...u, task: { ...u.task!, code: reason } } : u;
  });
}

const chf = (n: number) => String(Math.round(n));

/** Pure: one pair, one line: which one, then the figures. `n` pairs of the same line. */
export function troubleLine(t: Trouble, n = 1): string {
  const { unit: u } = t;
  // Galaxus writes the size at the end of the name: it must survive the cut.
  const [, name, end] = /^(.*?)(?:\s*\(([^()]{1,12})\))?$/.exec(u.productName.trim())!;
  const size = u.sizeLabel ?? end;
  const prices = t.sellChf ? (t.buyChf ? `vendue ${chf(t.sellChf)}, coûte ${chf(t.buyChf)}` : `vendue ${chf(t.sellChf)}`) : "";
  const facts = [prices, t.why, t.goat, t.cancelled && t.kind !== "FORGOTTEN" ? "1er achat annulé" : ""].filter(Boolean).join(", ");
  return `• ${u.orderRef} ${n > 1 ? `${n} × ` : ""}${name!.slice(0, 44).trim()}${size ? ` ${size}` : ""}${u.express ? " (express)" : ""}${facts ? ` : ${facts}` : ""}`;
}

const SECTIONS: Array<{ kind: TroubleKind; title: string; todo: string }> = [
  { kind: "TOO_EXPENSIVE", title: "Trop chères", todo: "accepter la perte ou rembourser" },
  { kind: "NO_SELLER", title: "Plus de vendeur sur StockX", todo: "acheter ailleurs ou rembourser" },
  { kind: "BY_HAND", title: "À acheter à la main", todo: "puis noter l'achat" },
  { kind: "FORGOTTEN", title: "Oubliées par l'acheteur", todo: "acheter à la main ou rembourser" },
];

/** Pure: the pairs by reason, `max` lines each; the pairs of one order line together. */
export function troubleSections(list: readonly Trouble[], max: number): string {
  return SECTIONS.flatMap(({ kind, title, todo }) => {
    const lines = new Map<string, Trouble[]>();
    for (const t of list) if (t.kind === kind) lines.set(t.unit.lineRef, [...(lines.get(t.unit.lineRef) ?? []), t]);
    if (!lines.size) return [];
    const shown = [...lines.values()].slice(0, max).map((ts) => troubleLine(ts[0]!, ts.length));
    if (lines.size > shown.length) shown.push(`  et ${lines.size - shown.length} de plus`);
    return [`${title.toUpperCase()} (${lines.size}) : ${todo}\n${shown.join("\n")}`];
  }).join("\n\n");
}

const linesIn = (list: readonly Trouble[]) => new Set(list.map((t) => t.unit.lineRef)).size;
const link = (): Pick<NtfyMessage, "click"> => {
  const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
  return base ? { click: `${base}/warehouse/orders` } : {};
};

/** Pure: one message for all the new ones. */
export function troubleMessage(list: readonly Trouble[]): NtfyMessage {
  const n = linesIn(list);
  return {
    title: n > 1 ? `${n} ventes à décider` : `À décider : ${list[0]!.unit.orderRef}`,
    message: `${troubleSections(list, 10)}\n\nToucher pour ouvrir « À acheter ».`,
    priority: "high",
    tags: ["warning"],
    retriedByCaller: true,
    ...link(),
  };
}

export type Bought = { count: number; chf: number };

/** Pure: the morning list: all that still waits, whether it was already said or not. Null when there is nothing to say. */
export function morningList(open: readonly Trouble[], bought: Bought, lots: Lots = { lines: 0, pieces: 0 }): NtfyMessage | null {
  const recent = open.filter((t) => !t.old);
  const old = linesIn(open) - linesIn(recent);
  if (!open.length && !bought.count && !lots.lines) return null;
  const n = linesIn(recent);
  const parts = [
    troubleSections(recent, 7),
    lots.lines ? `Lots de ${LOT} pièces et plus, à acheter par toi : ${lots.lines} (${lots.pieces} pièces), dans « À acheter ».` : "",
    old ? `Et ${old} ${old > 1 ? "anciennes" : "ancienne"} de plus de 45 jours, dans « À acheter ».` : "",
    `Achetées depuis hier : ${bought.count}${bought.count ? ` (${chf(bought.chf)} CHF)` : ""}.`,
    n ? "Cette liste revient chaque matin tant qu'il reste des paires." : "",
  ];
  return {
    title: n ? `Achats : ${n} ${n > 1 ? "ventes attendent" : "vente attend"} ta décision` : "Achats : rien à décider",
    message: parts.filter(Boolean).join("\n\n"),
    priority: "default",
    tags: ["sunrise"],
    retriedByCaller: true,
    ...link(),
  };
}

export type TroubleDeps = {
  units: () => Promise<TroubleUnit[]>;
  /** Lines waiting for an answer about Aubonne. */
  quiet: () => Promise<Set<string>>;
  claims: () => Promise<GoatClaim[]>;
  /** What was bought in the last 24 hours. */
  bought: () => Promise<Bought>;
  read: () => Promise<TroubleState | null>;
  write: (s: TroubleState) => Promise<void>;
  notify: (m: NtfyMessage) => Promise<boolean>;
};

const zurichDay = (now: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(new Date(now));

/** One pass: the morning list once a day, else the new ones. The very first pass only records; a message that did not leave is tried again. */
export async function runTroubleWatch(deps: TroubleDeps, now = Date.now()): Promise<{ open: number; told: number; first: boolean; list: boolean }> {
  const [units, quiet, claims, state] = await Promise.all([deps.units(), deps.quiet(), deps.claims(), deps.read()]);
  const open = troublesOf(units, now, quiet, claims);
  const told: Record<string, string> = {};
  for (const [k, at] of Object.entries(state?.told ?? {})) if (now - new Date(at).getTime() < KEEP_MS) told[k] = at;
  const fresh = open.filter((t) => !told[t.key]);
  const at = new Date(now).toISOString();
  const day = zurichDay(now);
  const listDue = Boolean(state) && state?.listDay !== day && zurichParts(new Date(now)).hour >= 8;
  const list = listDue ? morningList(open, await deps.bought(), lotsOf(units)) : null;
  const ring = list ?? (fresh.some((t) => !t.old) && state ? troubleMessage(fresh.filter((t) => !t.old)) : null);
  if (ring && !(await deps.notify(ring))) return { open: open.length, told: 0, first: false, list: false };
  for (const t of fresh) told[t.key] = at;
  const listDay = listDue ? day : state?.listDay;
  if (fresh.length || !state || listDue) await deps.write({ at, told, ...(listDay ? { listDay } : {}) });
  return { open: open.length, told: state ? fresh.length : 0, first: !state, list: Boolean(list) };
}

function liveDeps(): TroubleDeps {
  return {
    units: async () => {
      const [{ prisma }, { buildTodo }, { loadState }] = await Promise.all([import("@/app/lib/prisma"), import("@/lib/orderbook/todo"), import("@/lib/stockxAutoCheckout/galaxusNightBuyer")]);
      const r = await buildTodo(prisma, new Date(), { elsewhere: false });
      // Without the buyer's verdicts every pair would look forgotten.
      if (r.warnings.length && r.units.every((u) => !u.task)) throw new Error(r.warnings[0]);
      return withOwnWord(r.units, await loadState());
    },
    quiet: async () => {
      const { pendingWaitUntil, readShelfChecks } = await import("@/lib/aubonne/shelfStore");
      return new Set(Object.values(await readShelfChecks()).filter((c) => pendingWaitUntil(c)).map((c) => c.lineId));
    },
    claims: async () => (await import("@/lib/goat/claims")).listClaims(),
    bought: async () => {
      const [{ loadReduced }, { listClaims }] = await Promise.all([import("@/lib/stockxBuyer/ledger"), import("@/lib/goat/claims")]);
      const since = Date.now() - 24 * HOUR;
      const stockx = [...(await loadReduced()).states.values()].filter((s) => s.status === "bought" && s.at >= since).map((s) => Number(s.totalChf) || 0);
      const goat = listClaims().filter((c) => c.status === "paid" && c.at >= since).map((c) => Number(c.chf) || 0);
      const all = [...stockx, ...goat];
      return { count: all.length, chf: all.reduce((n, x) => n + x, 0) };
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
        if (r.told || r.first || r.list) console.info("[sale-trouble] pass", r);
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
