import { learnFromMail } from "./mailTracking";
import { prisma } from "@/app/lib/prisma";
import { touch } from "@/lib/alerts/heartbeat";
import { fetchRecentStockxBuyingOrders, fetchStockxBuyOrderDetailsFull, type StockxBuyingNode } from "@/galaxus/stx/stockxClient";
import { listStockxAccountTokens } from "@/lib/stockxToken";
import { readOrderPage } from "./stockxOrderPage";
import { bookTablesExist, cancelUnitSupply, setUnitSupply, type BookDb } from "./book";

/**
 * The StockX account itself, read where the auto-buyer is logged in: the "Buying" list (orders in progress) and
 * "History" (delivered, cancelled, refunded). For every purchase the book knows by its StockX order number, the
 * account's word moves the pair: received → ARRIVED, shipped → IN_TRANSIT (with the parcel number when the order
 * page gives it), cancelled or refunded → back to ORDERED, to be bought again. The channel copies of the purchase
 * (`GalaxusStockxMatch`, `OrderMatch`, `DecathlonStockxMatch`) get the same status so every screen agrees.
 *
 * Read only on StockX's side. Nothing is bought, nothing is written to any channel.
 *
 *   ORDERBOOK_STOCKX_SYNC=1                       also run by itself, every ORDERBOOK_STOCKX_SYNC_INTERVAL_MS (default 60 min)
 */

export type StockxWord = "DELIVERED" | "SHIPPED" | "CANCELLED" | "PENDING" | "UNKNOWN";

/** Pure: what a StockX buying status means for the parcel to us. */
export function wordFor(statusKey: string | null | undefined, statusTitle?: string | null): StockxWord {
  const key = String(statusKey ?? "").trim().toUpperCase();
  const title = String(statusTitle ?? "").trim().toUpperCase();
  if (/CANCEL|REFUND/.test(key) || (!key && /CANCEL|REFUND/.test(title))) return "CANCELLED";
  if (key === "BUYER_RECEIVED" || key === "DELIVERED" || key === "COMPLETED") return "DELIVERED";
  if (key === "AC_SHIPPED" || key === "SHIPPED" || key === "OUT_FOR_DELIVERY" || key === "IN_TRANSIT" || key === "SHIPPED_TO_BUYER") return "SHIPPED";
  if (!key) return "UNKNOWN";
  // Everything before the parcel leaves StockX: order created, seller shipping to StockX, verification, staged.
  // LINKED_ORDER ("Order Update"): the first seller did not ship and StockX moved the order to a new seller, with a new
  // date. Not a cancel: the pair is still coming.
  if (/^(ORDER_CREATED|CREATED|ORDERED|PENDING|MATCHED|SELLER_|AC_RECEIVED|AC_AUTHENTICATION|AC_STAGED|AC_VERIF|AC_PROCESS|LINKED_ORDER)/.test(key)) return "PENDING";
  return "UNKNOWN";
}

export const normalizeOrderNumber = (raw: string | null | undefined) => String(raw ?? "").trim().toUpperCase();

export type BuyingEntry = { node: StockxBuyingNode; token: string; list: "PENDING" | "HISTORICAL" };
export type BuyingIndex = Map<string, BuyingEntry>;

/** JWT `customer_uuid` claim, to read each account once when the same account's token comes twice. */
function accountOf(token: string): string {
  try {
    const part = (token.split(".")[1] || "").replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(Buffer.from(part.padEnd(Math.ceil(part.length / 4) * 4, "="), "base64").toString("utf8")) as Record<string, unknown>;
    const raw = payload["https://stockx.com/customer_uuid"];
    return typeof raw === "string" && raw ? raw.toLowerCase() : token.slice(-24);
  } catch {
    return token.slice(-24);
  }
}

/** The buying lists of every account, indexed by order number (a number seen in both lists keeps the historical word). */
export async function readBuyingLists(tokens: Array<{ token: string }>, opts: { first?: number; pendingPages?: number; historyPages?: number } = {}): Promise<{ index: BuyingIndex; accounts: number; nodes: number; errors: string[] }> {
  const index: BuyingIndex = new Map();
  const errors: string[] = [];
  const seen = new Set<string>();
  let accounts = 0;
  let nodes = 0;
  for (const { token } of tokens) {
    const account = accountOf(token);
    if (seen.has(account)) continue;
    seen.add(account);
    accounts += 1;
    for (const list of ["HISTORICAL", "PENDING"] as const) {
      try {
        const got = await fetchRecentStockxBuyingOrders(token, { state: list, first: opts.first ?? 100, maxPages: list === "PENDING" ? (opts.pendingPages ?? 6) : (opts.historyPages ?? 30) });
        nodes += got.length;
        for (const node of got) {
          const num = normalizeOrderNumber(node.orderNumber);
          if (!num) continue;
          const prior = index.get(num);
          if (prior && prior.list === "HISTORICAL") continue;
          index.set(num, { node, token, list });
        }
      } catch (err) {
        errors.push(`${list.toLowerCase()} (compte ${account.slice(0, 8)}) : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { index, accounts, nodes, errors };
}

export type StockxSyncResult = {
  ok: boolean;
  dryRun: boolean;
  accounts: number;
  nodes: number;
  units: number;
  matched: number;
  arrived: number;
  inTransit: number;
  cancelled: number;
  etaSet: number;
  unchanged: number;
  detailsRead: number;
  matchRowsUpdated: number;
  errors: string[];
  /** A few lines in words, for the person who ran it. */
  sample: string[];
};

const DAY = 86_400_000;
const frDate = (d: Date) => d.toLocaleDateString("fr-CH", { timeZone: "Europe/Zurich" });
const when = (node: StockxBuyingNode) => {
  const raw = node.state?.changedAt ?? node.state?.updatedAt ?? null;
  const d = raw ? new Date(raw) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
const etaOf = (node: StockxBuyingNode) => {
  const raw = node.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? node.estimatedDeliveryDateRange?.estimatedDeliveryDate ?? null;
  const d = raw ? new Date(raw) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/**
 * Reads the StockX accounts and writes their word into the book, for the purchases still open there (bought or
 * in transit, ordered in the last 90 days). `tokens` given: those accounts; absent: the ones the server knows.
 * `dryRun`: say what would change, write nothing.
 */
export async function syncBookFromStockxBuying(
  db: BookDb,
  opts: {
    tokens?: Array<{ token: string }>;
    now?: Date;
    dryRun?: boolean;
    detailsBudget?: number;
    actor?: string | null;
    /** Tells the Shopify customer that StockX found a new seller (once per purchase link). Default: the delay mail. */
    notifySellerReplaced?: (stockxOrderNumber: string) => Promise<void>;
  } = {}
): Promise<StockxSyncResult> {
  const now = opts.now ?? new Date();
  const dryRun = Boolean(opts.dryRun);
  const result: StockxSyncResult = { ok: true, dryRun, accounts: 0, nodes: 0, units: 0, matched: 0, arrived: 0, inTransit: 0, cancelled: 0, etaSet: 0, unchanged: 0, detailsRead: 0, matchRowsUpdated: 0, errors: [], sample: [] };
  const tokens = opts.tokens ?? (await listStockxAccountTokens().catch(() => []));
  if (!tokens.length) return { ...result, ok: false, errors: ["Aucun jeton StockX connu sur ce serveur."] };

  const lists = await readBuyingLists(tokens);
  result.accounts = lists.accounts;
  result.nodes = lists.nodes;
  result.errors.push(...lists.errors);
  if (!lists.index.size) return { ...result, ok: lists.errors.length === 0 };

  const units = await db.orderBookUnit.findMany({
    where: { supplierName: "STOCKX", supplierRef: { not: null }, state: { in: ["BOUGHT", "IN_TRANSIT"] }, orderedAt: { gte: new Date(now.getTime() - 90 * DAY) } },
    orderBy: [{ express: "desc" }, { orderedAt: "asc" }],
  });
  result.units = units.length;
  let detailsBudget = opts.detailsBudget ?? 25;
  const statusByNumber = new Map<string, { statusKey: string; awb: string | null; etaMin: Date | null; etaMax: Date | null }>();
  const say = (s: string) => {
    if (result.sample.length < 12) result.sample.push(s);
  };

  const unlisted: typeof units = [];
  for (const u of units) {
    const num = normalizeOrderNumber(u.supplierRef);
    const entry = lists.index.get(num);
    if (!entry) {
      unlisted.push(u);
      continue;
    }
    result.matched += 1;
    const { node, token } = entry;
    const statusKey = String(node.state?.statusKey ?? "").trim().toUpperCase();
    const word = wordFor(statusKey, node.state?.statusTitle);
    const label = `${u.channel} ${u.orderRef} · ${u.productName ?? ""} ${u.sizeLabel ?? ""}`.trim();
    const at = when(node);
    let awb: string | null = null;
    let etaMin: Date | null = null;
    let etaMax: Date | null = etaOf(node);

    if (word === "DELIVERED") {
      result.arrived += 1;
      say(`${label} : livrée selon StockX${at ? ` le ${frDate(at)}` : ""} (${statusKey}) → arrivée, à chercher au dépôt si pas scannée.`);
      if (!dryRun) await setUnitSupply(db, { unitId: u.id, source: "STOCKX", actor: opts.actor ?? null, deliveredAt: at ?? now, note: `Livrée selon le compte StockX (${statusKey}${at ? `, ${frDate(at)}` : ""}). À chercher au dépôt si elle n'a pas été scannée.` }, now);
    } else if (word === "CANCELLED") {
      result.cancelled += 1;
      say(`${label} : ${/REFUND/.test(statusKey) ? "remboursée" : "annulée"} selon StockX (${statusKey}) → à racheter.`);
      if (!dryRun) await cancelUnitSupply(db, { unitId: u.id, actor: opts.actor ?? null, note: `Achat ${/REFUND/.test(statusKey) ? "remboursé" : "annulé"} selon le compte StockX (${statusKey}${at ? `, ${frDate(at)}` : ""}) : à racheter.` }, now);
    } else if (word === "SHIPPED") {
      // The list has no parcel number: the order page does, when StockX attached one.
      if (!u.tracking && detailsBudget > 0 && node.chainId && node.orderId) {
        detailsBudget -= 1;
        result.detailsRead += 1;
        try {
          const d = await fetchStockxBuyOrderDetailsFull(token, { chainId: String(node.chainId), orderId: String(node.orderId) });
          awb = d.awb;
          etaMin = d.etaMin;
          etaMax = d.etaMax ?? etaMax;
        } catch (err) {
          result.errors.push(`${num} : page de commande illisible (${err instanceof Error ? err.message : String(err)})`);
        }
        if (!awb) awb = (await readOrderPage([{ token }], { chainId: String(node.chainId), orderId: String(node.orderId) }))?.tracking ?? null;
      }
      if (u.state === "IN_TRANSIT" && (u.tracking || !awb) && (u.eta || !etaMax)) {
        result.unchanged += 1;
      } else {
        result.inTransit += 1;
        say(`${label} : expédiée par StockX (${statusKey})${awb ? `, colis ${awb}` : ""} → en transit${etaMax && !u.eta ? `, livraison attendue le ${frDate(etaMax)}` : ""}.`);
        if (!dryRun) await setUnitSupply(db, { unitId: u.id, source: "STOCKX", actor: opts.actor ?? null, shippedAt: at ?? now, ...(awb && !u.tracking ? { tracking: awb } : {}), ...(etaMax && !u.eta ? { eta: etaMax } : {}), note: `Expédiée selon le compte StockX (${statusKey}${at ? `, ${frDate(at)}` : ""})${awb ? `, colis ${awb}` : ""}.` }, now);
      }
    } else if (word === "PENDING" && etaMax && (!u.eta || (statusKey === "LINKED_ORDER" && new Date(u.eta).getTime() !== etaMax.getTime()))) {
      result.etaSet += 1;
      say(`${label} : encore chez StockX (${statusKey}), livraison attendue le ${frDate(etaMax)}.`);
      if (!dryRun) await setUnitSupply(db, { unitId: u.id, source: "STOCKX", actor: opts.actor ?? null, eta: etaMax, note: `Livraison attendue le ${frDate(etaMax)} selon le compte StockX (${statusKey}).` }, now);
    } else {
      result.unchanged += 1;
    }
    if (statusKey) statusByNumber.set(num, { statusKey, awb, etaMin, etaMax });
  }

  // The channel copies of the purchase get the same word (not the hand-made rows: MANUAL, LOCAL_STOCK). LINKED_ORDER
  // is StockX's own word for "new seller found", not a hand-made row: it was skipped here, so those purchases froze.
  // A new date from StockX is written too, even when the word did not change.
  if (!dryRun && statusByNumber.size) {
    const any = db as unknown as Record<string, { updateMany: (args: unknown) => Promise<{ count: number }> }>;
    for (const table of ["galaxusStockxMatch", "orderMatch", "decathlonStockxMatch"]) {
      for (const [num, s] of statusByNumber) {
        try {
          const r = await any[table].updateMany({
            where: channelCopyWhere(table, num, s),
            data: { stockxStatus: s.statusKey, updatedAt: now, ...(s.awb ? { stockxAwb: s.awb } : {}), ...(s.etaMin ? { stockxEstimatedDelivery: s.etaMin } : {}), ...(s.etaMax ? { stockxLatestEstimatedDelivery: s.etaMax } : {}) },
          });
          result.matchRowsUpdated += r.count;
        } catch {
          // A table this database does not have, or a row shape that differs: the book is already right.
        }
      }
    }
  }
  // StockX moved a purchase to a new seller: the Shopify customer hears it with the new date (once per link).
  if (!dryRun) {
    const notify = opts.notifySellerReplaced ?? notifySellerReplacedByMail;
    for (const [num, s] of statusByNumber) {
      if (s.statusKey !== "LINKED_ORDER") continue;
      try {
        await notify(num);
      } catch (err) {
        result.errors.push(`${num} : mail « nouveau vendeur » non envoyé (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }

  // Only when both lists were read whole: otherwise "not listed" means nothing.
  if (!dryRun && !lists.errors.length) {
    const mail = await learnFromMail(db, unlisted.slice(0, 60), now);
    for (const line of mail.said) say(line);
    if (mail.error) result.errors.push(`Boîte mail : ${mail.error}`);
  }

  result.ok = result.errors.length === 0;
  return result;
}

const HAND_MADE = ["MANUAL", "LOCAL_STOCK"];
const TABLES_WITH_LATEST_ETA = new Set(["galaxusStockxMatch", "orderMatch"]);

/** Pure: which rows of a channel table take StockX's word (and date) for one purchase. */
export function channelCopyWhere(
  table: string,
  num: string,
  s: { statusKey: string; etaMax: Date | null }
): Record<string, unknown> {
  const base = { stockxOrderNumber: num, NOT: { stockxStatus: { in: HAND_MADE } } };
  if (!s.etaMax || !TABLES_WITH_LATEST_ETA.has(table)) return { ...base, AND: [{ NOT: { stockxStatus: s.statusKey } }] };
  return {
    ...base,
    OR: [
      { NOT: { stockxStatus: s.statusKey } },
      { stockxLatestEstimatedDelivery: null },
      { NOT: { stockxLatestEstimatedDelivery: s.etaMax } },
    ],
  };
}

/** Default customer notice for a purchase StockX moved to a new seller: the SELLER_REPLACED mail, once per link. */
async function notifySellerReplacedByMail(stockxOrderNumber: string): Promise<void> {
  const [{ prisma }, { isCustomerDelayMailEnabled }, { sendCustomerDelayMail }] = await Promise.all([
    import("@/app/lib/prisma"),
    import("@/lib/stockxDelayRebuy/flags"),
    import("@/lib/stockxDelayRebuy/sendCustomer"),
  ]);
  if (!isCustomerDelayMailEnabled()) return;
  const rows = await prisma.orderMatch.findMany({
    where: { stockxOrderNumber },
    select: { id: true, shopifyOrderName: true, shopifyLineItemId: true },
  });
  if (!rows.length) return;
  // Only a customer still waiting for this pair: order open, line not shipped yet.
  const { fulfillmentByLineId } = await import("@/lib/stockxBuyer/shopifyQueue");
  const shipped = await fulfillmentByLineId(rows.map((r) => r.shopifyLineItemId)).catch(() => new Map<string, string | null>());
  for (const r of rows) {
    const order = await prisma.shopifyOrder.findFirst({
      where: { orderName: { in: [r.shopifyOrderName, r.shopifyOrderName.replace(/^#/, "")] } },
      select: { cancelledAt: true, financialStatus: true },
    });
    if (order?.cancelledAt || /REFUNDED|VOIDED/.test(String(order?.financialStatus ?? "").toUpperCase().replace("PARTIALLY_REFUNDED", ""))) continue;
    const line = shipped.get(r.shopifyLineItemId) ?? shipped.get(r.shopifyLineItemId.replace(/\D/g, ""));
    if (String(line ?? "").toUpperCase() === "FULFILLED") continue;
    await sendCustomerDelayMail({ orderMatchId: r.id, kind: "SELLER_REPLACED" });
  }
}

export function startStockxSyncLoop(): void {
  if (process.env.ORDERBOOK_STOCKX_SYNC !== "1") {
    console.info("[orderbook-stockx] off (set ORDERBOOK_STOCKX_SYNC=1 to read the StockX accounts' buying lists every hour)");
    return;
  }
  const intervalMs = Math.max(Number(process.env.ORDERBOOK_STOCKX_SYNC_INTERVAL_MS ?? 60 * 60_000) || 0, 15 * 60_000);
  const tick = async () => {
    try {
      if (!(await bookTablesExist(prisma))) return;
      const r = await syncBookFromStockxBuying(prisma);
      console.info("[orderbook-stockx] synced", { accounts: r.accounts, nodes: r.nodes, matched: r.matched, arrived: r.arrived, inTransit: r.inTransit, cancelled: r.cancelled, etaSet: r.etaSet, errors: r.errors.length });
      if (r.ok) touch("stockxSync");
    } catch (err) {
      console.error("[orderbook-stockx] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), intervalMs).unref?.();
    }
  };
  console.info("[orderbook-stockx] loop start", { intervalMs });
  setTimeout(() => void tick(), 3 * 60_000).unref?.();
}
