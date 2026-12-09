/**
 * Taille stockée en EU quand on la connaît sûrement. Sinon on garde la taille telle que la source la donne (US/UK),
 * jamais une conversion devinée.
 *
 * Tables uniquement pour les modèles adultes hommes des marques dont la correspondance est standard :
 *   - Nike / Jordan : US → EU (la marque Jordan suit la table Nike)
 *   - adidas : UK → EU (adidas affiche UK ; US adidas homme = UK + 0.5, vérifié sur ~16 000 variantes KickDB par taille)
 * Femmes (W, Women's, Femme), enfants (GS, Y, Kids), autres marques : pas de conversion.
 * Yeezy Foam Runner (RNR, RNNR) et Slides : leur tableau de tailles n'est pas celui des chaussures adidas
 * (US 8 = EU 42, pas 41 1/3) ; la taille de la source reste, sauf si le catalogue donne l'EU exact (voir warehouseGtinLookup).
 */

const NIKE_US_MEN_TO_EU: Record<string, string> = {
  "6": "38.5",
  "6.5": "39",
  "7": "40",
  "7.5": "40.5",
  "8": "41",
  "8.5": "42",
  "9": "42.5",
  "9.5": "43",
  "10": "44",
  "10.5": "44.5",
  "11": "45",
  "11.5": "45.5",
  "12": "46",
};

const ADIDAS_UK_MEN_TO_EU: Record<string, string> = {
  "5": "38",
  "5.5": "38 2/3",
  "6": "39 1/3",
  "6.5": "40",
  "7": "40 2/3",
  "7.5": "41 1/3",
  "8": "42",
  "8.5": "42 2/3",
  "9": "43 1/3",
  "9.5": "44",
  "10": "44 2/3",
  "10.5": "45 1/3",
  "11": "46",
  "11.5": "46 2/3",
  "12": "47 1/3",
  "12.5": "48",
};

/** Women's, kids, and slides/sandals (their sizing does not follow the sneaker table): the source size stays. */
const WOMEN_OR_KIDS = /\b(women'?s?|wmns?|femme|damen|donna|kids?|\(gs\)|\(ps\)|\(td\)|youth|enfant|slides?|sandals?|slippers?|foam\s+r(nr|nnr|unner)|foam\s+runner)\b|\b\d+(\.\d)?(W|Y|C)\b/i;

export type SizeInput = { brand: string | null; name: string | null; sizeLabel: string | null };

/** EU value and label for a US/UK adult men's sneaker size, or null when the conversion is not certain. */
export function euSizeForSneaker(input: SizeInput): { sizeEu: string; sizeLabel: string } | null {
  const brand = String(input.brand ?? "").toLowerCase();
  const name = String(input.name ?? "");
  const label = String(input.sizeLabel ?? "").trim();
  if (!label || WOMEN_OR_KIDS.test(name) || WOMEN_OR_KIDS.test(label)) return null;

  const us = /^US\s*(\d{1,2}(?:\.\d)?)$/i.exec(label);
  const uk = /^UK\s*(\d{1,2}(?:\.\d)?)$/i.exec(label);
  if (us && (brand === "nike" || brand === "jordan")) {
    const eu = NIKE_US_MEN_TO_EU[us[1]];
    return eu ? { sizeEu: eu, sizeLabel: `EU ${eu}` } : null;
  }
  if (uk && brand === "adidas") {
    const eu = ADIDAS_UK_MEN_TO_EU[uk[1]];
    return eu ? { sizeEu: eu, sizeLabel: `EU ${eu}` } : null;
  }
  if (us && brand === "adidas") {
    // adidas men's US = UK + 0.5 (US 8 = UK 7.5 = EU 41 1/3)
    const ukValue = String(Number(us[1]) - 0.5);
    const eu = ADIDAS_UK_MEN_TO_EU[ukValue];
    return eu ? { sizeEu: eu, sizeLabel: `EU ${eu}` } : null;
  }
  return null;
}
