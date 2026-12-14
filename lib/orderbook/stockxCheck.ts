import { resolveStockxBuyForManualGalaxus } from "@/decathlon/stx/manualStockxEnrich";
import { listStockxAccountTokens } from "@/lib/stockxToken";
import { readOrderPage } from "./stockxOrderPage";
import { normalizeOrderNumber, wordFor, type StockxWord } from "./stockxSync";

/** What the StockX account says about one purchase, read before a person links it to a pair. */
export type StockxPurchase = {
  orderNumber: string;
  word: StockxWord;
  statusKey: string;
  product: string | null;
  size: string | null;
  tracking: string | null;
  eta: Date | null;
  purchasedAt: Date | null;
  changedAt: Date | null;
  /** False when StockX refused the order page: a missing parcel number then says nothing. */
  pageRead: boolean;
};

export type StockxCheck = { ok: true; purchase: StockxPurchase } | { ok: false; status: 404 | 503; error: string };

const date = (raw: unknown): Date | null => {
  const d = raw ? new Date(String(raw)) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
const text = (raw: unknown): string | null => String(raw ?? "").trim() || null;

/** Live read on every known account. Only the exact order number counts. */
export async function checkStockxPurchase(number: string): Promise<StockxCheck> {
  const notFound: StockxCheck = { ok: false, status: 404, error: `StockX ne trouve pas l'achat ${number} sur notre compte : rien n'a été modifié.` };
  const unreadable = (why: string): StockxCheck => ({ ok: false, status: 503, error: `StockX n'a pas répondu (${why}) : rien n'a été modifié, réessayer.` });
  let found: Awaited<ReturnType<typeof resolveStockxBuyForManualGalaxus>>;
  try {
    found = await resolveStockxBuyForManualGalaxus(number);
  } catch (err) {
    return unreadable(err instanceof Error ? err.message : String(err));
  }
  if (!found.ok) return found.reason.startsWith("order_not_found") ? notFound : unreadable(found.reason);
  const { listNode: node, details } = found;
  if (normalizeOrderNumber(node.orderNumber) !== normalizeOrderNumber(number)) return notFound;

  const order = (details?.order ?? {}) as { product?: { variant?: { product?: { title?: string; name?: string } } } };
  const statusKey = String(node.state?.statusKey ?? "").trim().toUpperCase();
  // The direct read is often refused: go back to the order page through the browser.
  let tracking = text(details?.awb);
  let pageRead = Array.isArray((details?.order as { states?: unknown } | null | undefined)?.states);
  if (!tracking && node.chainId && node.orderId) {
    const page = await readOrderPage(await listStockxAccountTokens().catch(() => []), { chainId: String(node.chainId), orderId: String(node.orderId) });
    if (page) {
      pageRead = true;
      tracking = page.tracking;
    }
  }
  return {
    ok: true,
    purchase: {
      orderNumber: number,
      word: wordFor(statusKey, node.state?.statusTitle),
      statusKey,
      product: text(order.product?.variant?.product?.title ?? order.product?.variant?.product?.name ?? node.productVariant?.product?.title),
      size: text(node.localizedSizeTitle),
      tracking,
      eta: date(details?.etaMax ?? node.estimatedDeliveryDateRange?.latestEstimatedDeliveryDate ?? node.estimatedDeliveryDateRange?.estimatedDeliveryDate),
      purchasedAt: date(node.purchaseDate ?? node.creationDate),
      changedAt: date(node.state?.changedAt ?? node.state?.updatedAt),
      pageRead,
    },
  };
}

const fr = (d: Date) => d.toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });
const WORD: Record<StockxWord, string> = { DELIVERED: "livrée", SHIPPED: "expédiée", CANCELLED: "annulée", PENDING: "pas encore expédiée", UNKNOWN: "statut inconnu" };

/** Pure: the purchase in one line, so the person can see it is the right pair. */
export function describePurchase(p: StockxPurchase): string {
  return [
    [p.product, p.size].filter(Boolean).join(" "),
    `${WORD[p.word]}${p.changedAt ? ` le ${fr(p.changedAt)}` : ""}${p.statusKey ? ` (${p.statusKey})` : ""}`,
    p.purchasedAt ? `achetée le ${fr(p.purchasedAt)}` : null,
    p.tracking ? `colis ${p.tracking}` : p.pageRead ? "pas encore de numéro de colis" : "numéro de colis non lu (StockX bloque la page de commande)",
    p.eta && p.word !== "DELIVERED" ? `prévue le ${fr(p.eta)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
