/**
 * W-54 — product family: what a rack level is dedicated to. Pure (server and screens).
 *
 *  - A LEVEL belongs to one family (SHOES is the general default).
 *  - An item's family is read from its brand / name, unless corrected by hand on the item.
 *  - Unlike the box format (W-53), the family IS a filter: see `familyFilter.ts`.
 */
export const PRODUCT_FAMILIES = ["SHOES", "CROCS", "APPAREL", "POKEMON", "GOODS"] as const;
export type ProductFamily = (typeof PRODUCT_FAMILIES)[number];
export const FAMILY_LABEL: Record<ProductFamily, string> = { SHOES: "Chaussures", CROCS: "Crocs", APPAREL: "Vêtements", POKEMON: "Pokémon", GOODS: "Jeux & divers" };

export const isProductFamily = (v: unknown): v is ProductFamily => typeof v === "string" && (PRODUCT_FAMILIES as readonly string[]).includes(v);

/**
 * Boxes of identical small pieces (socks, cards…) stand on levels of their own: a level is « Boîtes » or it is a
 * family of pairs, never both. An ITEM never has this family (it is only a level type), so a pair is never proposed
 * a boxes level, and a box is never proposed any other.
 */
export const BOXES_FAMILY = "BOXES" as const;
export const LEVEL_FAMILIES = [...PRODUCT_FAMILIES, BOXES_FAMILY] as const;
export type LevelFamily = (typeof LEVEL_FAMILIES)[number];
export const LEVEL_FAMILY_LABEL: Record<LevelFamily, string> = { ...FAMILY_LABEL, BOXES: "Boîtes" };
export const isLevelFamily = (v: unknown): v is LevelFamily => typeof v === "string" && (LEVEL_FAMILIES as readonly string[]).includes(v);
export const familyLabel = (v: string): string => (isLevelFamily(v) ? LEVEL_FAMILY_LABEL[v] : v);

/**
 * The levels that take an item of this family, best first. Crocs come in bags and have their own levels (2026-12-29);
 * they are still shoes: with no room left there, or put down by hand, a general shoe level takes them. The reverse never
 * happens: a shoe box is never sent to a Crocs level.
 * Games and other goods (toys, card boxes, cables) work the same way since 2026-12-30: their own levels first, the
 * general stock when those are full, as before they had any. Pulls and Pokémon stay strictly on their own levels.
 */
export const levelFamiliesFor = (family: LevelFamily): LevelFamily[] => (family === "CROCS" || family === "GOODS" ? [family, "SHOES"] : [family]);

export type FamilyFacts = { override?: string | null; brand?: string | null; name?: string | null; sizeLabel?: string | null; sizeEu?: string | null };

/** A shoe size: a collaboration (« Nike x Pokémon », « adidas LEGO ») stays with the shoes. */
const SHOE_SIZE = /^\s*((eu|us|uk)\s*)*([mwyc]\s*)?\d{1,2}([.,]5| [12]\/3)?\s*(c|y|w|m)?\s*$/i;
/** A size range: clogs (« EU 39-40 ») — or socks (« 38-42 »), which the name tells apart. */
const RANGE_SIZE = /^\s*((eu|us|uk)\s*)*\d{1,2}([.,]5)?\s*-\s*\d{1,2}([.,]5)?\s*$/i;
/** A letter size (S, XL, S/M) is clothing. */
const LETTER_SIZE = /^\s*((us|eu)\s*)*((x{0,3}[sl]|m)(\s*\/\s*(x{0,3}[sl]|m))?)\s*$/i;
const APPAREL = /\b(hoodie|sweatshirt|sweatpants|crewneck|t-?shirt|tee|jersey|jacket|veste|doudoune|pull|pantalon|pants|jeans|shorts|tracksuit|beanie|bonnet|socks|chaussettes|bodysuit|cagoule|balaclava|hood|cap|casquette|gloves|gants|scarf|echarpe)\b/;
/** Proof of a shoe when the size says nothing (« Unique », missing): a footwear word or a sneaker brand. */
const FOOTWEAR = /\b(shoes?|sneakers?|schuhe|chaussures?|baskets?|buty|scarpe|zapatillas|trainers?|boots?|clogs?|slides?|mules?|sandals?|slippers?|loafers?|dunk|jordan|yeezy|air max|air force|samba|gazelle|campus|1906r?|9060|2002r|550|gel-\w+|kayano|novablast|clifton|bondi|speedcross|xt-6)\b/;
const SNEAKER_BRANDS = /\b(nike|jordan|adidas|new balance|asics|hoka|hoka one one|on running|salomon|puma|converse|vans|crocs|ugg|reebok|saucony|mizuno|birkenstock|dr\.? martens|timberland|veja|autry|golden goose|onitsuka tiger|on cloud\w*)\b/;
/** Any Crocs shoe, by brand or name (« Crocs Classic Clog », « Salehe Bembury x Crocs »). */
const CROCS = /\bcrocs\b/;
/** Known goods: games, cards and their accessories, consoles, figures, bags. */
const GOODS = /\b(lego|ravensburger|asmodee|hasbro|mattel|playmobil|funko|monopoly|puzzle|jeux? de societe|board ?game|tcg|booster|yu-?gi-?oh|lorcana|magic the gathering|one piece card|dragon shield|card drawers?|deck ?box|sleeves|playmat|binder|ultra pro|meta quest|oculus|playstation|ps5|nintendo|switch 2|xbox|steam deck|console|controller|manette|figurine|figure|plush|peluche|backpack|sac a dos|bag|tote|duffle|crossbody|wallet|keychain|porte-?cles)\b/;

/**
 * Shoes only with proof (a shoe size, a footwear word or a sneaker brand), Crocs among them on their own; clothing by
 * letter size or name; Pokémon by name; everything else is « Jeux & divers ». Without a rack of that family on the site, the item still goes with the
 * general stock (familyFilter.effectiveFamily), so nothing changes until such a rack exists.
 */
export function resolveProductFamily(f: FamilyFacts): ProductFamily {
  if (isProductFamily(f.override)) return f.override;
  if (f.sizeLabel && LETTER_SIZE.test(f.sizeLabel)) return "APPAREL";
  const text = `${f.brand ?? ""} ${f.name ?? ""}`.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const shoe = CROCS.test(text) ? "CROCS" : "SHOES";
  if ([f.sizeLabel, f.sizeEu].some((s) => s && SHOE_SIZE.test(s))) return shoe;
  if (APPAREL.test(text)) return "APPAREL";
  if ([f.sizeLabel, f.sizeEu].some((v) => v && RANGE_SIZE.test(v))) return shoe;
  if (/\bpokemon\b/.test(text)) return "POKEMON";
  if (GOODS.test(text)) return "GOODS";
  if (FOOTWEAR.test(text) || SNEAKER_BRANDS.test(text)) return shoe;
  return "GOODS";
}
