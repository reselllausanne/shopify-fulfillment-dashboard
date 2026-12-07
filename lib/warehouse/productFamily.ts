/**
 * W-54 — product family: what a rack level is dedicated to. Pure (server and screens).
 *
 *  - A LEVEL belongs to one family (SHOES is the general default).
 *  - An item's family is read from its brand / name, unless corrected by hand on the item.
 *  - Unlike the box format (W-53), the family IS a filter: see `familyFilter.ts`.
 */
export const PRODUCT_FAMILIES = ["SHOES", "APPAREL", "POKEMON", "GOODS"] as const;
export type ProductFamily = (typeof PRODUCT_FAMILIES)[number];
export const FAMILY_LABEL: Record<ProductFamily, string> = { SHOES: "Chaussures", APPAREL: "Vêtements", POKEMON: "Pokémon", GOODS: "Jeux & divers" };

export const isProductFamily = (v: unknown): v is ProductFamily => typeof v === "string" && (PRODUCT_FAMILIES as readonly string[]).includes(v);
export const familyLabel = (v: string): string => (isProductFamily(v) ? FAMILY_LABEL[v] : v);

export type FamilyFacts = { override?: string | null; brand?: string | null; name?: string | null; sizeLabel?: string | null; sizeEu?: string | null };

/** A shoe size: a collaboration (« Nike x Pokémon », « adidas LEGO ») stays with the shoes. */
const SHOE_SIZE = /^\s*((eu|us|uk)\s*)?\d{1,2}([.,]5| [12]\/3)?\s*(c|y|w|m)?\s*$/i;
/** A letter size (S, XL, S/M) is clothing. */
const LETTER_SIZE = /^\s*((x{0,3}[sl]|m)(\s*\/\s*(x{0,3}[sl]|m))?)\s*$/i;
const APPAREL = /\b(hoodie|sweatshirt|sweatpants|crewneck|t-?shirt|tee|jersey|jacket|veste|doudoune|pull|pantalon|pants|jeans|shorts|tracksuit|beanie|bonnet|socks|chaussettes)\b/;
const GOODS = /\b(lego|ravensburger|asmodee|hasbro|mattel|playmobil|funko|monopoly|puzzle|jeux? de societe|board ?game|tcg|booster|yu-?gi-?oh|lorcana|magic the gathering|one piece card)\b/;

export function resolveProductFamily(f: FamilyFacts): ProductFamily {
  if (isProductFamily(f.override)) return f.override;
  if (f.sizeLabel && LETTER_SIZE.test(f.sizeLabel)) return "APPAREL";
  if ([f.sizeLabel, f.sizeEu].some((s) => s && SHOE_SIZE.test(s))) return "SHOES";
  const text = `${f.brand ?? ""} ${f.name ?? ""}`.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (APPAREL.test(text)) return "APPAREL";
  if (/\bpokemon\b/.test(text)) return "POKEMON";
  return GOODS.test(text) ? "GOODS" : "SHOES";
}
