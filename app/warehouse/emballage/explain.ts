import type { ScanResult } from "@/app/lib/scanEngine/types";

/**
 * The packing desk decides without asking, and says why when nothing leaves (pure, no I/O).
 */

type GtinOrder = NonNullable<ScanResult["gtin"]>["orders"][number];

const open = (o: GtinOrder) => !o.cancelledAt && Math.max(0, Number(o.remaining ?? o.quantity - (o.shipped ?? 0))) > 0;

/**
 * Same barcode open in a Galaxus warehouse order AND a Galaxus direct one: the customer order gets the pair and
 * leaves on the scan (owner 2026-12-15: cartons are for what no customer waits for). The oldest direct order first.
 */
export function oldestGalaxusTarget(scan: ScanResult): { to: "BOX" | "DIRECT"; order: GtinOrder | null } {
  const rows = (scan.gtin?.orders ?? []).filter((o) => (o.channel ?? "galaxus") === "galaxus" && open(o));
  const oldest = (list: GtinOrder[]) => [...list].sort((a, b) => a.orderDate.localeCompare(b.orderDate))[0] ?? null;
  const direct = oldest(rows.filter((o) => o.isDirectDelivery));
  if (direct) return { to: "DIRECT", order: direct };
  return { to: "BOX", order: oldest(rows.filter((o) => !o.isDirectDelivery)) };
}

const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "2-digit", timeZone: "Europe/Zurich" }) : "";

const CHANNEL: Record<string, string> = { galaxus: "Galaxus", shopify: "Shopify", decathlon: "Decathlon" };

export function orderRef(o: GtinOrder): string {
  const ch = o.channel ?? "galaxus";
  if (ch === "shopify") return `Shopify ${o.shopifyOrderName ?? o.shopifyOrderId ?? ""}`.trim();
  if (ch === "decathlon") return `Decathlon ${o.decathlonOrderId ?? o.orderNumber ?? ""}`.trim();
  return `Galaxus ${o.isDirectDelivery ? "direct" : "entrepôt"} ${o.orderNumber ?? o.galaxusOrderId ?? ""}`.trim();
}

/** The state of one order line of a barcode, in the words of the packing table. */
export function orderState(o: GtinOrder): { tone: "ok" | "warn" | "muted"; text: string } {
  if (o.cancelledAt) return { tone: "muted", text: `annulée le ${day(o.cancelledAt)}` };
  const remaining = Math.max(0, Number(o.remaining ?? o.quantity - (o.shipped ?? 0)));
  if (remaining > 0) return { tone: "ok", text: `${remaining} à expédier` };
  const shipment = (o.shipments ?? []).find((s) => s.shippedAt) ?? (o.shipments ?? [])[0];
  if (shipment?.shippedAt || o.warehouseMarkedShippedAt) return { tone: "warn", text: `déjà expédiée le ${day(shipment?.shippedAt ?? o.warehouseMarkedShippedAt)}${shipment?.trackingNumber ? ` (${shipment.trackingNumber})` : ""}` };
  return { tone: "warn", text: "déjà expédiée" };
}

export type Explanation = { title: string; lines: string[] };

/**
 * Why a scan made nothing leave: the code is unknown, or it names orders that are all shipped / cancelled,
 * or a StockX parcel that no customer order is linked to. `registry`: what the order book says of the code.
 */
export function explainNothing(scan: ScanResult, code: string, registry: string | null): Explanation {
  const lines: string[] = [];
  const g = scan.gtin;
  if (g?.orders?.length) {
    const closed = g.orders.filter((o) => !open(o));
    if (closed.length === g.orders.length) {
      return {
        title: `Code-barres connu, mais plus rien à expédier (${g.productName ?? g.gtin}).`,
        lines: closed.slice(0, 6).map((o) => `${orderRef(o)} · ${day(o.orderDate)} · ${orderState(o).text}`),
      };
    }
  }
  const s = scan.stxInboundBuy;
  if (s) {
    const ref = s.galaxusOrderNumber ?? s.galaxusOrderId;
    if (s.orderCancelledAt) return { title: `Colis StockX ${s.stockxOrderNumber ?? ""} : la commande ${ref ?? ""} est annulée.`.replace(/\s+/g, " "), lines: [`Annulée le ${day(s.orderCancelledAt)} : ne pas l'expédier, la ranger.`] };
    if (!ref) return { title: `Colis StockX ${s.stockxOrderNumber ?? ""} reconnu, mais lié à aucune commande client.`.replace(/\s+/g, " "), lines: ["Achat sans commande en face : le ranger en stock, ou le lier à sa commande sur la page Galaxus entrepôt."] };
  }
  // The engine drops a Shopify link whose order is already fulfilled, cancelled or too old: nothing to ship for it.
  if (scan.shopifyMatchSuppressed) lines.push("Ce colis était lié à une commande Shopify déjà expédiée, annulée ou trop ancienne : rien à expédier pour elle. La paire rentre en stock.");
  if (scan.error?.message) lines.push(`Moteur de scan : ${scan.error.message}`);
  if (registry) return { title: registry, lines };
  const gtinLike = /^\d{8}$|^\d{12,14}$/.test(code.replace(/\s+/g, ""));
  return {
    title: gtinLike ? "Aucune commande à expédier ne porte ce code-barres." : "Code inconnu : ni colis attendu, ni commande.",
    lines: lines.length ? lines : [gtinLike ? "Autre code que la commande : chercher le modèle et la taille, puis « C'est cette paire ». Sinon : « Rentrer en stock »." : "Vérifier le numéro (étiquette StockX, UPS, DHL) ou chercher la commande par SKU ou nom."],
  };
}

export const channelName = (c: string | undefined) => CHANNEL[c ?? "galaxus"] ?? c ?? "";
