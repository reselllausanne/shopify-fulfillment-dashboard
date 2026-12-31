import { invalid } from "./errors";

/**
 * A pair in hand that no order wants: the verdict of a scan at the packing or reception desk (pure, no I/O).
 *
 * Supplier parcels (StockX) are dropshipping: they arrive sold and leave with the order. When the order is gone
 * (cancelled, already shipped with another pair, or the buy never had an order: phantom / double buy), the pair becomes
 * our own stock and the screen must say so in plain words, with one button. The judge reads what the order book knows
 * of the code (every unit it ever named, open or closed; `SurplusBookHit`) and what the scan engine found, reduced to
 * channel-neutral facts by the caller (`SurplusScanFacts`). It decides only after the engine ran its live supplier
 * fallback: that fallback may link the buy to an open order.
 */

export type SurplusReason = "ORDER_CANCELLED" | "ALREADY_SHIPPED" | "ALL_PACKED" | "NO_ORDER";

/** What the order book knows of one unit the code names. `open`: still to prepare; `left`: the parcel went out. */
export type SurplusBookHit = {
  open: boolean;
  left: boolean;
  cancelled: boolean;
  /** Still open, and its pair is already in an open carton: it waits for no other. */
  packed?: boolean;
  orderRef: string;
  gtin?: string | null;
  sku?: string | null;
  productName?: string | null;
  sizeLabel?: string | null;
  /** The purchase reference (supplier order number). */
  supplierRef?: string | null;
  /** The inbound parcel number. */
  tracking?: string | null;
};

/** What the scan engine found for the code, without any channel in it (the adapter lives in the app). */
export type SurplusScanFacts = {
  /** The parcel number as the engine normalised it, when the code is one. */
  awb: string | null;
  /** A supplier buy the code names, with the customer order behind it (none, open, or cancelled). */
  buy: { orderRef: string | null; orderKnown: boolean; orderCancelled: boolean; stockxOrderNumber: string | null; awb: string | null; gtin: string | null } | null;
  /** The orders the engine knows for a box barcode. */
  barcode: { gtin: string | null; productName: string | null; orders: { orderRef: string | null; open: boolean; cancelled: boolean }[] } | null;
  /** A supplier order found live for the parcel number, and whether a customer order claims it. */
  live: { stockxOrderNumber: string | null; claimed: boolean } | null;
  /** The inbound parcel as the supplier describes it; `matched`: an open customer line took it. */
  inbound: { awb: string | null; sku: string | null; size: string | null; productName: string | null; stockxOrderNumber: string | null; matched: boolean } | null;
};

export const NO_FACTS: SurplusScanFacts = { awb: null, buy: null, barcode: null, live: null, inbound: null };

export type SurplusIdentity = {
  gtin: string | null;
  sku: string | null;
  size: string | null;
  name: string | null;
  stockxOrderNumber: string | null;
  awb: string | null;
};

export type SurplusVerdict =
  | { surplus: false; why: "OPEN_ORDER"; orderRef: string | null }
  | { surplus: false; why: "UNKNOWN_CODE" }
  | {
      surplus: true;
      reason: SurplusReason;
      /** BOOK: an order named the pair; STOCKX: a supplier buy / parcel without an order; NONE: a barcode nothing waits for. */
      evidence: "BOOK" | "STOCKX" | "NONE";
      identity: SurplusIdentity;
      orderRef: string | null;
      /** No barcode known for the pair: the box barcode has to be scanned before it enters the stock. */
      needsBarcode: boolean;
    };

export type SurplusInput = {
  bookHits: SurplusBookHit[];
  facts: SurplusScanFacts | null;
  /** GTIN found in the catalogue for the parcel's SKU and size, when the book and the buy carry none. */
  catalogGtin?: string | null;
};

const str = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};
const gtinOf = (code: string): string | null => {
  const digits = code.replace(/\s+/g, "");
  return /^\d{8}$|^\d{12,14}$/.test(digits) ? digits : null;
};

/** The first non-empty value wins: the book, then the buy, then the inbound parcel, then the catalogue. */
function identityOf(code: string, input: SurplusInput, hit: SurplusBookHit | null): SurplusIdentity {
  const f = input.facts ?? NO_FACTS;
  const codeGtin = gtinOf(code);
  // A box barcode names a model: the purchase and the parcel of an order it found are another pair's. Kept, they made
  // two surplus pairs of one size a single entry (the parcel number is the action key).
  const own = codeGtin ? null : hit;
  return {
    gtin: str(hit?.gtin) ?? str(f.buy?.gtin) ?? str(f.barcode?.gtin) ?? codeGtin ?? str(input.catalogGtin),
    sku: str(hit?.sku) ?? str(f.inbound?.sku),
    size: str(hit?.sizeLabel) ?? str(f.inbound?.size),
    name: str(hit?.productName) ?? str(f.inbound?.productName) ?? str(f.barcode?.productName),
    stockxOrderNumber: str(f.buy?.stockxOrderNumber) ?? str(f.live?.stockxOrderNumber) ?? str(f.inbound?.stockxOrderNumber) ?? str(own?.supplierRef),
    awb: str(f.buy?.awb) ?? str(f.inbound?.awb) ?? str(own?.tracking) ?? (codeGtin ? null : str(f.awb) ?? str(code)),
  };
}

export function judgeSurplus(code: string, input: SurplusInput): SurplusVerdict {
  const hits = input.bookHits ?? [];
  const f = input.facts ?? NO_FACTS;
  const verdict = (reason: SurplusReason, evidence: "BOOK" | "STOCKX" | "NONE", orderRef: string | null, hit: SurplusBookHit | null): SurplusVerdict => {
    const identity = identityOf(code, input, hit);
    return { surplus: true, reason, evidence, identity, orderRef, needsBarcode: !identity.gtin };
  };

  // 1. The order book: an open unit anywhere means the pair is wanted.
  const open = hits.find((h) => h.open && !h.packed) ?? hits.find((h) => h.open);
  if (open) {
    // Every pair ordered is in a carton already: one more box of that barcode is one too many. A parcel number is one
    // pair, so read again it is the pair in the carton.
    if (open.packed && gtinOf(code)) return verdict("ALL_PACKED", "BOOK", open.orderRef, open);
    return { surplus: false, why: "OPEN_ORDER", orderRef: open.orderRef };
  }
  if (hits.length) {
    // Every unit the code names is closed: the most recent one says why.
    const [h] = hits;
    return verdict(hits.some((x) => x.left) ? "ALREADY_SHIPPED" : h.cancelled ? "ORDER_CANCELLED" : "NO_ORDER", "BOOK", h.orderRef, h);
  }

  // 2. The scan engine: a supplier buy for a customer order.
  if (f.buy) {
    if (f.buy.orderCancelled) return verdict("ORDER_CANCELLED", "STOCKX", f.buy.orderRef, null);
    if (!f.buy.orderKnown) return verdict("NO_ORDER", "STOCKX", null, null);
    return { surplus: false, why: "OPEN_ORDER", orderRef: f.buy.orderRef };
  }

  // 3. Barcode orders the engine knows.
  const orders = f.barcode?.orders ?? [];
  if (orders.length) {
    const openOrder = orders.find((o) => o.open);
    if (openOrder) return { surplus: false, why: "OPEN_ORDER", orderRef: openOrder.orderRef };
    return verdict(orders.some((o) => !o.cancelled) ? "ALREADY_SHIPPED" : "ORDER_CANCELLED", "BOOK", orders[0].orderRef, null);
  }

  // 4. A supplier order found live, or an inbound parcel, that no order claims.
  if ((f.live && !f.live.claimed) || (f.inbound && !f.inbound.matched)) return verdict("NO_ORDER", "STOCKX", null, null);

  // 5. A box barcode nothing waits for: the pair goes to stock (or to the reception form to be identified).
  if (gtinOf(code)) return verdict("NO_ORDER", "NONE", null, null);
  return { surplus: false, why: "UNKNOWN_CODE" };
}

/** Why the pair is ours now, in the words of the desk. */
export function surplusWords(v: Extract<SurplusVerdict, { surplus: true }>): { title: string; detail: string } {
  const ref = v.orderRef ? ` ${v.orderRef}` : "";
  switch (v.reason) {
    case "ORDER_CANCELLED":
      return { title: `Commande${ref} annulée : cette paire n'a plus de client.`, detail: "Ne pas l'expédier. Elle rentre en stock, à vendre." };
    case "ALREADY_SHIPPED":
      return { title: `Achat en double : la commande${ref} est déjà partie.`, detail: "Cette paire est en trop. Elle rentre en stock, à vendre." };
    case "ALL_PACKED":
      return { title: "Toutes les paires commandées de ce modèle sont déjà dans un carton.", detail: "Même paire scannée deux fois : rien à faire. Autre paire : elle est en trop, elle rentre en stock." };
    default:
      return v.evidence === "NONE"
        ? { title: "Aucune commande n'attend ce code-barres.", detail: "Si la boîte porte un autre code que la commande, chercher le modèle dans la liste. Sinon la paire rentre en stock." }
        : { title: "Achat StockX sans commande en face.", detail: "Personne ne l'attend : elle rentre en stock, à vendre." };
  }
}

const slug = (v: string) => v.replace(/[^A-Za-z0-9]/g, "").slice(0, 60);

/**
 * One action key per physical parcel, the same on every retry: the parcel number first, else the supplier order number
 * (one parcel each). A bare barcode names a model, not a pair: two surplus pairs of the same size must give two units,
 * so the caller draws a key once per card instead (`fallback`).
 */
export function surplusOpKey(identity: Pick<SurplusIdentity, "awb" | "stockxOrderNumber">, fallback: () => string): string {
  const awb = str(identity.awb);
  const order = str(identity.stockxOrderNumber);
  if (awb) return `noorder-awb-${slug(awb.toUpperCase())}`;
  if (order) return `noorder-stx-${slug(order.toUpperCase())}`;
  return fallback();
}

// ───────────────────────────── The book's side, injected ─────────────────────────────

export type SurplusLookup = {
  /** Every unit the order book ever named with this code, most recent first; empty without the book. */
  hits: SurplusBookHit[];
  /** The GTIN the catalogue gives for the parcel's SKU and size, when asked and found once. */
  catalogGtin: string | null;
};

/** What the application plugs in (the order book and the catalogue live outside this module). */
export type SurplusSource = {
  hitsFor(code: string): Promise<SurplusBookHit[]>;
  gtinForSku?(sku: string, size: string | null): Promise<string | null>;
};

let source: SurplusSource | null = null;
export function setSurplusSource(next: SurplusSource | null): void {
  source = next;
}

export async function surplusLookup(input: { code: string; sku?: string | null; size?: string | null }): Promise<SurplusLookup> {
  const code = String(input.code ?? "").trim();
  if (!code) throw invalid("Code requis.");
  // An order book that does not answer is an error for the desk, never « nobody waits »: the pair of an open order
  // would go to stock instead of packing.
  const hits = source ? await source.hitsFor(code) : [];
  const sku = str(input.sku);
  const catalogGtin = sku && source?.gtinForSku && !hits.some((h) => h.gtin) ? await source.gtinForSku(sku, str(input.size)).catch(() => null) : null;
  return { hits, catalogGtin };
}
