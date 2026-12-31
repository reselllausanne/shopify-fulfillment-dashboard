import { decathlonMirrorMode } from "@/decathlon/stock/config";
import { isWarehouseGalaxusMirrorLive, warehouseShopifyMirrorMode } from "../warehouseChannelStock/config";

/** What each sales channel does with a depositor's priced pairs today: read from the env switches, no database. */
export type PartnerChannelView = { id: "galaxus" | "shop" | "decathlon"; name: string; active: boolean; note: string };

export function partnerChannelStatus(env: NodeJS.ProcessEnv = process.env): { channels: PartnerChannelView[]; publishedReason: string; countPublished: boolean } {
  const galaxus = isWarehouseGalaxusMirrorLive(env);
  const shop = warehouseShopifyMirrorMode(env) === "live";
  const decathlon = decathlonMirrorMode(env) === "live";
  return {
    channels: [
      {
        id: "galaxus",
        name: "Galaxus",
        active: galaxus,
        note: galaxus
          ? "Vos paires contrôlées et avec un prix sont en vente sur Galaxus, livrées en 2 jours ouvrés. Le prix affiché est celui que vous fixez ici."
          : "Publication en préparation : vos prix sont enregistrés et serviront dès l'ouverture.",
      },
      { id: "shop", name: "Boutique en ligne Resell Lausanne", active: shop, note: shop ? "Vos paires contrôlées et avec un prix y sont en vente, livrées en 48 h, au prix que vous fixez ici." : "Publication en préparation." },
      { id: "decathlon", name: "Decathlon", active: decathlon, note: decathlon ? "Vos paires des marques acceptées par Decathlon y sont en vente. Vous touchez le même montant que sur Galaxus." : "Plus tard." },
    ],
    publishedReason: galaxus
      ? `Paires contrôlées, neuves, avec un prix, en vente sur Galaxus${shop ? " et sur notre boutique" : ""} en ce moment.`
      : "Aucune publication sur un canal de vente n'est active pour le stock en dépôt à ce stade.",
    countPublished: galaxus,
  };
}
