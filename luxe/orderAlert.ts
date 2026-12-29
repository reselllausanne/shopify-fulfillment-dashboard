/**
 * A customer ordered a Luxe piece: the phone rings with the supplier's page, and says whether it is still there.
 * A person buys it; nothing is bought here.
 */
import type { NtfyMessage } from "@/lib/notify/ntfy";
import { SUPPLIER, type Reading } from "./session";
import type { Piece } from "./watch";

export type LuxeUnit = { id: string; orderRef: string; sku: string | null; productName: string; state: string; orderedAt: Date | string };
const MAX_AGE_MS = 14 * 86_400_000;

/** Pure: the Luxe pieces nobody has bought yet. */
export function luxeToBuy(units: LuxeUnit[], now: Date): LuxeUnit[] {
  return units.filter((u) => u.state === "ORDERED" && u.sku?.startsWith("LUX-") && now.getTime() - new Date(u.orderedAt).getTime() < MAX_AGE_MS);
}

export function luxeOrderMessage(u: LuxeUnit, piece: Piece | null, r: Reading | null): NtfyMessage {
  const there = !piece
    ? "Fiche introuvable dans Shopify : chercher la pièce à la main."
    : !r
      ? `Disponibilité non lue. Coût noté : ${piece.source.costEur} EUR hors TVA.`
      : r.open
        ? `Encore disponible : ${r.eur} EUR hors TVA. À acheter maintenant.`
        : "N'est plus disponible chez le fournisseur : prévenir le client et rembourser.";
  return {
    title: `Luxe vendu : ${u.orderRef}`,
    message: `${u.productName}\n${there}${piece ? `\nRéférence fournisseur : ${piece.source.sku}` : ""}`,
    priority: "high",
    tags: ["handbag"],
    ...(piece ? { click: `${SUPPLIER}/products/${piece.source.handle}` } : {}),
    dedupeKey: `luxe-order:${u.id}`,
    dedupeTtlMs: 30 * 86_400_000,
  };
}
