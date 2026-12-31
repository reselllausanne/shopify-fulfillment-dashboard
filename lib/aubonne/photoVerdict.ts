/** One scanned style + the tag price → the few facts to show while walking past. */
import type { ScanResult } from "./opportunity";
import type { ShopTag } from "./tagText";
import { aubonneVerdict, type VerdictCode } from "./verdict";

export type PhotoSize = { sizeEu: string | null; level: string | null; code: VerdictCode; profitChf: number | null; maxBuyChf: number | null };

export type PhotoItem = {
  styleColor: string;
  name: string | null;
  priceChf: number | null;
  code: VerdictCode | "INCONNU";
  /** Sizes worth taking (or worth it under `maxBuyChf` when the price was not read). */
  buy: PhotoSize[];
  maybe: PhotoSize[];
  maxBuyChf: number | null;
  /** True when the store scan knows which sizes are on the shelf. */
  shelfKnown: boolean;
  /** Every size seen on the shelf, worth it or not. */
  inStore: PhotoSize[];
  note: string | null;
};

export function photoItem(tag: ShopTag, scan: ScanResult): PhotoItem {
  const base = { styleColor: tag.styleColor, name: tag.name, priceChf: tag.priceChf, buy: [], maybe: [], maxBuyChf: null, shelfKnown: false, inStore: [] };
  if (!scan.ok) return { ...base, code: "INCONNU", note: "Modèle absent de nos données (vérifie le code sur l'étiquette)." };

  const shelfKnown = scan.sizes.some((s) => s.level != null);
  const inShop = shelfKnown ? scan.sizes.filter((s) => s.level && s.level !== "OOS") : scan.sizes;
  const judged: PhotoSize[] = inShop.map((s) => {
    const v = aubonneVerdict({ resale: s.resale, demand: s.demand, tagPriceChf: tag.priceChf });
    return { sizeEu: s.sizeEu, level: s.level, code: v.code, profitChf: v.profitChf, maxBuyChf: v.maxBuyChf };
  });
  const maxima = judged.map((s) => s.maxBuyChf).filter((n): n is number => n != null);
  const maxBuyChf = maxima.length ? Math.max(...maxima) : null;
  // Without a price the verdict is « PRIX »: list the sizes that have a buy price at all.
  const buy = judged.filter((s) => (tag.priceChf == null ? s.maxBuyChf != null : s.code === "ACHETER"));
  const maybe = judged.filter((s) => s.code === "POTENTIEL");
  const priced = inShop.some((s) => s.resale.netRevenueChf != null);
  // No resale price is « we do not know », not « do not buy ».
  const code: PhotoItem["code"] =
    inShop.length && !priced ? "INCONNU" : tag.priceChf == null && maxBuyChf != null ? "PRIX" : buy.length ? "ACHETER" : maybe.length ? "POTENTIEL" : "NON";
  const note = !inShop.length ? "Plus aucune taille en rayon." : !priced ? "Pas de prix de revente connu." : null;
  return { ...base, name: scan.product.name ?? tag.name, code, buy, maybe, maxBuyChf, shelfKnown, inStore: shelfKnown ? judged : [], note };
}
