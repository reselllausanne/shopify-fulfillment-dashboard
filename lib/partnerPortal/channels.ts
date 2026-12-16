import { isWarehouseGalaxusMirrorLive } from "../warehouseChannelStock/config";

/** What each sales channel does with a depositor's priced pairs today: read from the env switches, no database. */
export type PartnerChannelView = { id: "galaxus" | "shop" | "decathlon"; name: string; active: boolean; note: string };

export function partnerChannelStatus(env: NodeJS.ProcessEnv = process.env): { channels: PartnerChannelView[]; publishedReason: string } {
  const galaxus = isWarehouseGalaxusMirrorLive(env);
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
      { id: "shop", name: "Boutique en ligne Resell Lausanne", active: false, note: "Publication en préparation." },
      { id: "decathlon", name: "Decathlon", active: false, note: "Plus tard." },
    ],
    publishedReason: galaxus
      ? "Vos paires avec un prix sont publiées sur Galaxus ; le nombre exact n'est pas affiché ici."
      : "Aucune publication sur un canal de vente n'est active pour le stock en dépôt à ce stade.",
  };
}
