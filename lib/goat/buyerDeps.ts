/** What the GOAT buyer reads and writes in our own systems (buyer.ts holds the logic). */
import path from "node:path";
import { normalizeGoatOrder } from "@/app/lib/goat/normalize";
import { prisma } from "@/app/lib/prisma";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { listOpenUnits, setUnitSupply, type BookUnit } from "@/lib/orderbook/book";
import { ALERT_MAX_AGE_MS } from "@/lib/orderbook/goatOrderAlert";
import { goatSalesOf, styleOfSku } from "@/lib/orderbook/goatSale";
import { goatEta, goatWord } from "@/lib/orderbook/goatSync";
import { plainRef } from "@/lib/orderbook/rules";
import { buildTodo } from "@/lib/orderbook/todo";
import { filterRebuyHits, findUnlinkedStockxMatches, searchGmailPurchaseHits } from "@/lib/stockxAutoCheckout/prebuyDedupe";
import { hold } from "@/lib/stockxBuyer/control";
import { goatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { BUYER_DIR, loadReduced, readJson, type Reduced } from "@/lib/stockxBuyer/ledger";
import { jobKey } from "@/lib/stockxBuyer/policy";
import { linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";
import type { BuyDeps, GoatJob } from "./buyer";
import { withGoatCheckout } from "./checkout";
import { pairKeyOf } from "./claims";
import { linkGoatPurchase } from "./link";
import { readGoatOrders } from "./read";

/** A Galaxus attempt leaves no closing mark when nothing changed: past this age it is an old one. */
const GALAXUS_ATTEMPT_MS = 30 * 60_000;
const POSSIBLE_BUY = new Set(["paid_no_number", "inflight_possible_buy", "inflight_unverifiable"]);

/** Pure: what the StockX buyer's ledger says against buying this pair elsewhere. `cancelled`: the purchase that fell through. */
export function stockxSays(r: Reduced, key: string, now: number, cancelled: string | null = null): string | null {
  for (const [k, a] of r.inflight) if (pairKeyOf(k) === key && (a.source === "shopify" || now - a.t < GALAXUS_ATTEMPT_MS)) return "l'acheteur StockX est dessus";
  for (const [k, s] of r.states) {
    if (pairKeyOf(k) !== key) continue;
    if (s.status === "bought" && cancelled && plainRef(s.stockxOrderNumber) === plainRef(cancelled)) continue;
    if (s.status === "bought") return "déjà achetée sur StockX";
    if (s.status === "done") return "rien à acheter selon l'acheteur StockX";
    if (s.status === "held") return "mise de côté par une personne";
    if (s.status === "needs_review" && POSSIBLE_BUY.has(String(s.reason))) return "achat StockX possible, à vérifier";
  }
  return null;
}

/** Pure: the StockX buyer's key for a unit of the order book; null for a channel the GOAT buyer leaves alone. */
export function unitKey(u: Pick<BookUnit, "channel" | "lineRef" | "unitIndex" | "orderRef">): string | null {
  if (u.channel === "SHOPIFY") return /\d/.test(u.lineRef) ? jobKey("shopify", { lineItemId: u.lineRef, orderRef: u.orderRef }) : null;
  if (/^GALAXUS_/.test(u.channel)) return jobKey("galaxus", { lineId: u.lineRef, unitIndex: u.unitIndex, orderRef: u.orderRef });
  return null;
}

/** What the customer paid for each unit: the Galaxus line, or the shop line when the order total does not say less (a discount). */
async function salePrices(units: BookUnit[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const galaxus = units.filter((u) => /^GALAXUS_/.test(u.channel));
  const shop = units.filter((u) => u.channel === "SHOPIFY");
  const [lines, orders, cache] = await Promise.all([
    galaxus.length ? prisma.galaxusOrderLine.findMany({ where: { id: { in: galaxus.map((u) => u.lineRef) } }, select: { id: true, unitNetPrice: true } }) : [],
    shop.length ? prisma.shopifyOrder.findMany({ where: { orderName: { in: shop.map((u) => u.orderRef) } }, select: { orderName: true, totalSalesChf: true } }) : [],
    readJson<Record<string, { lines?: Array<{ lineItemId?: string; saleChf?: number | null }> }>>(path.join(BUYER_DIR, "shopify-lines-cache.json"), {}),
  ]);
  for (const u of galaxus) {
    const price = Number(lines.find((l) => l.id === u.lineRef)?.unitNetPrice);
    if (price > 0) out.set(u.id, price);
  }
  const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
  for (const u of shop) {
    const line = cache[u.orderRef]?.lines?.find((l) => digits(l.lineItemId) === digits(u.lineRef));
    const total = Number(orders.find((o) => o.orderName === u.orderRef)?.totalSalesChf);
    const price = Math.min(Number(line?.saleChf) || Infinity, total > 0 ? total : Infinity);
    if (line && Number.isFinite(price)) out.set(u.id, price);
  }
  return out;
}

/** The pairs to buy that are on sale at a GOAT price. `order`: that order only, whatever its age. */
export async function findGoatJobs(order?: string): Promise<Array<GoatJob & { orderedAt: Date }>> {
  const all = await listOpenUnits(prisma);
  const perLine = new Map<string, number>();
  for (const u of all) if (u.channel === "SHOPIFY") perLine.set(u.lineRef, (perLine.get(u.lineRef) ?? 0) + 1);
  const units = all.filter(
    (u) =>
      u.state === "ORDERED" &&
      !u.express &&
      // Nothing bought, or a purchase the supplier cancelled.
      (!u.supplierRef || u.supplyCancelledAt) &&
      unitKey(u) &&
      // As the StockX buyer: a person handles an order delivered abroad, and a shop line of several pairs.
      (u.channel !== "SHOPIFY" || (["CH", "LI"].includes(String(u.countryCode ?? "CH").toUpperCase()) && perLine.get(u.lineRef) === 1)) &&
      (!order || u.orderRef.replace(/^#/, "") === order.replace(/^#/, ""))
  );
  const sales = await goatSalesOf(prisma, units);
  const wanted = units.filter((u) => sales.has(u.id));
  if (!wanted.length) return [];
  const [todo, prices] = await Promise.all([buildTodo(prisma, new Date(), { elsewhere: false }), salePrices(wanted)]);
  const toBuy = new Set(todo.units.filter((u) => u.issue.kind === "TO_BUY" || u.issue.kind === "SUPPLIER_CANCELLED").map((u) => u.id));
  return wanted.flatMap((u) => {
    const s = sales.get(u.id)!;
    if (!toBuy.has(u.id) || !s.slug) return [];
    return [{ key: unitKey(u)!, unitId: u.id, orderRef: u.orderRef, title: u.productName, channel: u.channel === "SHOPIFY" ? ("SHOPIFY" as const) : ("GALAXUS" as const), saleChf: prices.get(u.id) ?? null, goatId: s.goatId, slug: s.slug, sizeUs: s.sizeUs, url: s.url, knownChf: s.chf, stuck: Date.now() - u.orderedAt.getTime() >= ALERT_MAX_AGE_MS, orderedAt: u.orderedAt }];
  });
}

const no = (why: string, tell = false) => ({ why, tell });

async function taken(job: GoatJob): Promise<{ why: string; tell: boolean } | null> {
  const u = await prisma.orderBookUnit.findUnique({ where: { id: job.unitId } });
  const cancelled = u?.supplyCancelledAt ? u.supplierRef : null;
  const stockx = stockxSays(await loadReduced(), job.key, Date.now(), cancelled);
  if (stockx) return no(stockx);
  if (!u || u.state !== "ORDERED" || (u.supplierRef && !cancelled)) return no("la commande a changé d'état");
  if (job.channel === "SHOPIFY") {
    const id = u.lineRef.replace(/\D/g, "");
    const m = await prisma.orderMatch.findMany({ where: { shopifyLineItemId: { in: [u.lineRef, id, `gid://shopify/LineItem/${id}`] } }, select: { stockxOrderNumber: true, stockxStatus: true } });
    if (m.some((x) => linkedBuyBlocksNewPurchase(x))) return no("déjà achetée sur StockX");
    // The shop itself, now: a line refunded, cancelled or shipped since the last reading is gone from the open lines.
    const { loadShopifyLine } = await import("@/lib/stockxCheckout");
    const live = await loadShopifyLine(u.orderRef, u.lineRef, { strictLine: true }).then(() => null, (err: Error) => err.message);
    if (live) return no(`la boutique ne confirme pas la ligne : ${live.slice(0, 120)}`);
  } else {
    const where = { galaxusOrderLineId: u.lineRef, unitIndex: u.unitIndex };
    const [m, ext] = await Promise.all([prisma.galaxusStockxMatch.findMany({ where, select: { stockxOrderNumber: true, stockxStatus: true } }), prisma.galaxusExternalBuy.count({ where: { ...where, cancelledAt: null } })]);
    if (ext || m.some((x) => linkedBuyBlocksNewPurchase(x))) return no("déjà achetée");
  }
  // A person may have bought it by hand without noting it: on GOAT the mails say it, on StockX the account's own list does
  // (same model and size, linked to no order). A read that fails blocks the purchase.
  const style = styleOfSku(u.sku, u.sizeLabel) ?? (await styleOfUnit(u.gtin));
  const line = { shopifyOrderName: u.orderRef, shopifyOrderId: u.orderKey, shopifyLineItemId: u.lineRef, shopifyCreatedAt: u.orderedAt.toISOString(), title: u.productName, sku: style, sizeEU: u.sizeLabel ?? /\(([^()]+)\)\s*$/.exec(u.productName)?.[1] ?? null, gtin: u.gtin };
  const [mails, unlinked] = await Promise.all([searchGmailPurchaseHits(line, { always: true }), findUnlinkedStockxMatches(line)]);
  let hits = { gmailHits: mails.filter((m) => m.provider === "GOAT"), stxCandidates: unlinked };
  // What belongs to the cancelled purchase itself is no news; what came after it is.
  if (cancelled) hits = filterRebuyHits(hits, { stockxOrderNumber: cancelled, purchasedAt: u.purchasedAt });
  // A number written on another pair of the book is that pair's.
  const mailNumber = (subject: string) => /#(\d{6,})/.exec(subject)?.[1] ?? "";
  const numbers = [...new Set([...hits.gmailHits.map((m) => mailNumber(m.subject)), ...hits.stxCandidates.map((c) => c.orderNumber)])].filter(Boolean);
  const theirs = new Set(numbers.length ? (await prisma.orderBookUnit.findMany({ where: { supplierRef: { in: numbers }, id: { not: u.id } }, select: { supplierRef: true } })).map((x) => x.supplierRef) : []);
  const stx = hits.stxCandidates.find((c) => !theirs.has(c.orderNumber));
  if (stx) return no(`un achat StockX de ce modèle et de cette taille n'est lié à aucune commande (${stx.orderNumber})`, true);
  const mail = hits.gmailHits.find((m) => !theirs.has(mailNumber(m.subject)));
  return mail ? no(`un mail d'achat GOAT existe déjà pour ce modèle (${mail.date.slice(0, 10)})`, true) : null;
}

async function styleOfUnit(gtin: string | null): Promise<string | null> {
  if (!gtin) return null;
  const rows = await prisma.$queryRawUnsafe<Array<{ style: string | null }>>(
    `SELECT p."styleId" AS style FROM "SupplierVariant" sv JOIN "KickDBVariant" kv ON sv."supplierVariantId" = 'stx_' || kv."kickdbVariantId" JOIN "KickDBProduct" p ON p."id" = kv."productId" WHERE sv."gtin" = $1 AND sv."supplierVariantId" LIKE 'stx\\_%' LIMIT 1`,
    gtin
  );
  return rows[0]?.style ?? null;
}

/** GOAT itself for one product (1 credit), then our prices and stock of every size, then the feeds. */
async function rereadGoatPrices(goatId: number): Promise<void> {
  const [{ linkedByGoatId, refreshGoatLive }, { ingestPcktPricesForProducts }, { flushStxRefreshMarketplaceFeedPush }] = await Promise.all([import("@/pckt/goatPrices"), import("@/pckt/ingest"), import("@/galaxus/ops/stxRefreshFeedPush")]);
  const products = await linkedByGoatId(goatId);
  for (const p of products) await refreshGoatLive(p);
  if (!products.length) return;
  const r = await ingestPcktPricesForProducts(products.map((p) => p.id));
  if (r.errors.length) throw new Error(String(r.errors[0]));
  flushStxRefreshMarketplaceFeedPush();
}

export function liveBuyDeps(): BuyDeps {
  return {
    taken,
    checkout: withGoatCheckout,
    history: async () => new Map((await readGoatOrders()).map((raw) => normalizeGoatOrder(raw)).flatMap((o) => (o ? [o.number, o.orderNumber].filter(Boolean).map((n) => [String(n), goatWord(o.statusKey, o.statusTitle)] as const) : []))),
    model: goatCostModel,
    record: async (job, goatOrder, chf) => {
      await setUnitSupply(prisma, { unitId: job.unitId, source: "GOAT", actor: "acheteur GOAT", supplierName: "GOAT", supplierRef: goatOrder, purchasedAt: new Date(), eta: goatEta(new Date()), note: `Achetée sur GOAT par l'acheteur automatique, environ ${Math.round(chf)} CHF tout compris.` });
      // The channel's record of the purchase (scan, cost, customer mails). The follow-up writes it again if this fails.
      const u = await prisma.orderBookUnit.findUniqueOrThrow({ where: { id: job.unitId } });
      await linkGoatPurchase(u, { number: goatOrder, word: null, chf }).catch((err) => console.error("[goat-buyer] purchase record", job.orderRef, err instanceof Error ? err.message : String(err)));
      // The claim already keeps the StockX buyer away; the hold is what the console shows.
      await hold(job.key, `achetée sur GOAT ${goatOrder}`);
    },
    notify: notifyNtfy,
    reread: rereadGoatPrices,
  };
}
