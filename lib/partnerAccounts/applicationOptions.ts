/** Choices of the application form. No imports: the public page (client) and the service share them. */

export const APPLICATION_KINDS = ["COMPANY", "PERSON"] as const;
export const APPLICATION_VOLUMES = ["UNDER_50", "FROM_50_TO_200", "FROM_200_TO_1000", "OVER_1000"] as const;
export const APPLICATION_CATEGORIES = ["SNEAKERS", "APPAREL", "ACCESSORIES", "COLLECTIBLES", "OTHER"] as const;

export const VOLUME_LABELS: Record<(typeof APPLICATION_VOLUMES)[number], string> = {
  UNDER_50: "Moins de 50 paires par mois",
  FROM_50_TO_200: "50 à 200 paires par mois",
  FROM_200_TO_1000: "200 à 1000 paires par mois",
  OVER_1000: "Plus de 1000 paires par mois",
};

export const CATEGORY_LABELS: Record<(typeof APPLICATION_CATEGORIES)[number], string> = {
  SNEAKERS: "Sneakers",
  APPAREL: "Vêtements",
  ACCESSORIES: "Accessoires",
  COLLECTIBLES: "Objets de collection",
  OTHER: "Autre",
};
