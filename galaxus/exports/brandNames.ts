/**
 * Galaxus refuses a product whose brand it does not know (« Brand is missing », 27,701 products on 2026-12-28). Some
 * shops write a product line as the brand: « Clarks shoes » is refused while « Clarks », in the same file, never is.
 * Only lines whose parent brand was in that file without a single refusal are listed.
 */
const PARENT_BRAND: Record<string, string> = {
  "clarks shoes": "Clarks",
  "calvin klein golf": "Calvin Klein",
  "lacoste kids": "Lacoste",
  "under armour golf": "Under Armour",
  "converse kids": "Converse",
  "diesel kids": "Diesel",
  "xti kids": "Xti",
  "cmp - collective (of) moving people": "CMP",
  "cmp leisure": "CMP",
  "k-swiss lifestyle": "K-Swiss",
  "head bike": "Head",
  "head racket": "Head",
  "head swimming": "Head",
  "leki alpino": "Leki",
  "levi´s plus": "Levi´s",
  "levi's blue tab": "Levi's",
  "mares aquazone": "Mares",
  "p.a.c. original": "P.A.C.",
};

/** The brand as Galaxus knows it: HTML codes left by a shop are decoded, a product line becomes its brand. */
export function galaxusBrandName(value: string): string {
  const text = value.replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
  return PARENT_BRAND[text.toLowerCase()] ?? text;
}
