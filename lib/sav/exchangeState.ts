/**
 * Where a size exchange stands, read from its return file (MarketplaceReturn.rawJson.customerExchange). Pure.
 *
 * Rule of 2026-12-20 (Théo): an exchange is never penalised (prepaid label, no fee) and the new size is bought only
 * once the returned pair has been checked « ok » at the warehouse. A pair that comes back worn, damaged or wrong never
 * triggers a second buy: the SAV decides (exchange anyway, refund with a deduction, or refuse).
 *
 *   waiting_return    the Shopify return holds the replacement size, not processed: no new order line, nothing to buy
 *   awaiting_payment  processed after the check, the replacement costs more: Shopify invoiced the difference, the buy
 *                     waits until the order has nothing left to pay
 *   released          processed (and paid): the new line is on the order, the buyer takes it like any open line
 *   cancelled         the exchange part was taken off the return (refund or refusal decided by the SAV)
 *
 * An exchange opened before this rule was processed at once: it reads as released, with no release date.
 */

export type ExchangeState = "waiting_return" | "awaiting_payment" | "released" | "cancelled";

export type ExchangeLine = {
  replacementVariantId: string;
  replacementSku: string | null;
  replacementTitle: string | null;
  unitPriceDelta: number | null;
  /** Where the SAV's screen saw it cheapest when the exchange was recorded, in words. */
  seenAt: string | null;
  seenUrl: string | null;
};

export type ExchangeInfo = {
  state: ExchangeState;
  lines: ExchangeLine[];
  /** What the customer pays more (the replacement costs more), as quoted when it was opened. */
  priceDifferenceDue: number;
  /** What goes back to the customer (the replacement costs less), as quoted when it was opened. */
  priceCreditDue: number;
  /** What the shop offers on the difference: under 20 by the rule, or more when the SAV chose it. */
  priceOffered: number;
  /** Bought by a person, elsewhere than StockX: the buyer never takes the new line, it only says so once released. */
  buyByHand: boolean;
  /** When the new size was handed to the buyer (processed and paid). Null for the exchanges processed at once. */
  releasedAt: string | null;
  /** Order lines Shopify created for the replacement, once processed. */
  newLineItemIds: string[];
  openedBy: "customer" | "staff" | null;
  /** A return the SAV turned into an exchange: the return it replaced on Shopify. */
  convertedFrom: { returnId: string; name: string | null } | null;
  /** The SAV validated the exchange although the pair was not ok at the check. */
  forcedBy: string | null;
};

const STATES: ExchangeState[] = ["waiting_return", "awaiting_payment", "released", "cancelled"];

const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

/** The exchange of a return file, or null when the file is a plain return. */
export function exchangeOf(rawJson: unknown): ExchangeInfo | null {
  const ex = obj(obj(rawJson).customerExchange);
  if (ex.intent !== "exchange") return null;
  const state: ExchangeState = STATES.includes(ex.state) ? ex.state : "released";
  const lines: ExchangeLine[] = (Array.isArray(ex.lines) ? ex.lines : [])
    .map((l: any) => ({
      replacementVariantId: String(l?.replacementVariantId ?? ""),
      replacementSku: str(l?.replacementSku),
      replacementTitle: str(l?.replacementTitle),
      unitPriceDelta: l?.unitPriceDelta === null || l?.unitPriceDelta === undefined ? null : num(l.unitPriceDelta),
      seenAt: num(l?.purchase?.chf) > 0 ? `≈ ${Math.round(num(l.purchase.chf))} CHF sur ${str(l.purchase.source) ?? "?"}${str(l.purchase.sizeUs) ? `, taille US ${str(l.purchase.sizeUs)}` : ""}` : null,
      seenUrl: str(l?.purchase?.url),
    }))
    .filter((l: ExchangeLine) => l.replacementVariantId);
  const from = obj(ex.convertedFrom);
  return {
    state,
    lines,
    priceDifferenceDue: num(ex.priceDifferenceDue),
    priceCreditDue: num(ex.priceCreditDue),
    priceOffered: num(ex.priceOffered),
    buyByHand: ex.buyByHand === true,
    releasedAt: str(ex.releasedAt),
    newLineItemIds: (Array.isArray(ex.newLineItemIds) ? ex.newLineItemIds : []).map((x: unknown) => String(x)).filter(Boolean),
    openedBy: ex.openedBy === "customer" || ex.openedBy === "staff" ? ex.openedBy : null,
    convertedFrom: from.returnId ? { returnId: String(from.returnId), name: str(from.name) } : null,
    forcedBy: str(ex.forcedBy),
  };
}

export type ReleaseStep =
  /** Nothing to do yet: the parcel is not checked. */
  | "wait_return"
  /** Checked ok: process it now (the buy follows). */
  | "release"
  /** Checked, not ok: the SAV decides; nothing is bought by itself. */
  | "sav_decides"
  /** Already processed, cancelled, or the file is closed. */
  | "none";

/** What the release job does with one exchange file. Pure. */
export function releaseStep(file: { localStatus: string; inspectionCondition: string | null; exchange: ExchangeInfo | null }): ReleaseStep {
  const ex = file.exchange;
  if (!ex || ex.state !== "waiting_return") return "none";
  if (file.localStatus === "pending_receipt" || file.localStatus === "failed" || file.localStatus === "inspecting") return "wait_return";
  if (file.localStatus !== "inspected") return "none";
  return file.inspectionCondition === "ok" ? "release" : "sav_decides";
}

/** The words of the SAV screens for an exchange. */
export function exchangeWord(ex: ExchangeInfo, file: { localStatus: string; inspectionCondition: string | null }): string {
  const size = ex.lines.map((l) => l.replacementTitle ?? l.replacementSku ?? "nouvelle taille").join(", ");
  const money = [
    ex.priceDifferenceDue > 0 ? ` Le client paiera ${ex.priceDifferenceDue.toFixed(2)} de plus après le contrôle.` : "",
    ex.priceOffered > 0 ? ` Différence de ${ex.priceOffered.toFixed(2)} offerte.` : "",
    ex.priceCreditDue > 0 ? ` ${ex.priceCreditDue.toFixed(2)} lui seront rendus après le contrôle.` : "",
  ].join("");
  const seen = ex.lines.map((l) => l.seenAt).filter(Boolean).join(", ");
  const byHand = `à acheter à la main${seen ? ` (${seen})` : ""}`;
  const bought = ex.buyByHand ? byHand : "acheté";
  switch (ex.state) {
    case "cancelled":
      return `Échange annulé (${size}).`;
    case "released":
      return ex.buyByHand ? `Échange validé : ${size} ${byHand}.` : `Échange validé : ${size} part à l'achat${ex.releasedAt ? "" : " (échange ancien, traité tout de suite)"}.`;
    case "awaiting_payment":
      return `Échange validé, en attente du paiement de la différence (${ex.priceDifferenceDue.toFixed(2)}) : ${size} sera ${bought} dès qu'il est payé.`;
    case "waiting_return": {
      const step = releaseStep({ localStatus: file.localStatus, inspectionCondition: file.inspectionCondition, exchange: ex });
      if (step === "sav_decides") return `Échange vers ${size} bloqué : la paire revenue n'est pas en bon état. À la SAV de décider (échanger quand même, rembourser avec retenue, ou refuser).`;
      if (step === "release") return `Échange vers ${size} : paire contrôlée ok, validation en cours.`;
      return `Échange vers ${size} : ${bought} dès que la paire revenue est contrôlée ok à l'entrepôt.${money}`;
    }
  }
}

export type BuyerExchangeRow = { externalOrderId: string; rawJson: unknown };

export type BuyerExchangeView = {
  /** Orders whose replacement was handed over: loaded even when older than the buyer's window. Value: when. */
  released: Map<string, number>;
  /** SKUs (lower case) the buyer must not buy yet on that order: the replacement of an exchange not released. */
  lockedSkus: Map<string, Set<string>>;
  /** Order lines the buyer must not buy yet (replacement processed, difference not paid). */
  lockedLineIds: Set<string>;
  /** SKUs (lower case) a person buys on that order, once the exchange is released: said, never bought by the buyer. */
  byHandSkus: Map<string, Map<string, { seenAt: string | null; url: string | null }>>;
};

const orderKey = (name: string) => `#${String(name ?? "").trim().replace(/^#/, "")}`;
const numericId = (gid: string) => String(gid ?? "").replace(/^gid:\/\/shopify\/\w+\//, "");

/** The exchanges as the StockX buyer needs them. Pure. */
export function buyerExchangeView(rows: BuyerExchangeRow[]): BuyerExchangeView {
  const view: BuyerExchangeView = { released: new Map(), lockedSkus: new Map(), lockedLineIds: new Set(), byHandSkus: new Map() };
  for (const row of rows) {
    const ex = exchangeOf(row.rawJson);
    if (!ex) continue;
    const order = orderKey(row.externalOrderId);
    if (ex.state === "released") {
      if (!ex.releasedAt) continue;
      const at = new Date(ex.releasedAt).getTime();
      if (Number.isFinite(at)) view.released.set(order, Math.max(view.released.get(order) ?? 0, at));
      if (ex.buyByHand) {
        const byHand = view.byHandSkus.get(order) ?? new Map<string, { seenAt: string | null; url: string | null }>();
        for (const l of ex.lines) if (l.replacementSku) byHand.set(l.replacementSku.toLowerCase(), { seenAt: l.seenAt, url: l.seenUrl });
        view.byHandSkus.set(order, byHand);
      }
      continue;
    }
    if (ex.state === "cancelled") continue;
    const skus = view.lockedSkus.get(order) ?? new Set<string>();
    for (const l of ex.lines) if (l.replacementSku) skus.add(l.replacementSku.toLowerCase());
    view.lockedSkus.set(order, skus);
    for (const id of ex.newLineItemIds) {
      view.lockedLineIds.add(id);
      view.lockedLineIds.add(numericId(id));
    }
  }
  return view;
}

/** Is this order line held back by an exchange not released yet? Pure. */
export function lineLockedByExchange(view: BuyerExchangeView, orderName: string, line: { lineItemId: string | null; sku: string | null }): boolean {
  if (line.lineItemId && (view.lockedLineIds.has(line.lineItemId) || view.lockedLineIds.has(numericId(line.lineItemId)))) return true;
  const skus = view.lockedSkus.get(orderKey(orderName));
  return Boolean(skus && line.sku && skus.has(line.sku.toLowerCase()));
}

/** Is this order line the new article of an exchange a person buys? Where it was seen, or null when it is not. Pure. */
export function lineBoughtByHand(view: BuyerExchangeView, orderName: string, line: { sku: string | null }): { seenAt: string | null; url: string | null } | null {
  return (line.sku && view.byHandSkus.get(orderKey(orderName))?.get(line.sku.toLowerCase())) || null;
}
