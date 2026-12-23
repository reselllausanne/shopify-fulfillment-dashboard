/**
 * Names and pictures found online for a barcode (Google Shopping, web shops) are written for that shop, not for ours:
 * "LEGO 40904 Festive Gingerbread Lantern - BRICKshop LEGO 4090…", "Happy Plugs. Varenummer", a 92 px search
 * thumbnail. These helpers turn them into something a product page can carry, or say that they cannot.
 */

/** Labels a shop puts next to the name ("Manufacturer:", "Varenummer", "Art.-Nr."), never part of the product. */
const LABEL_WORDS =
  /(?:^|[\s.,;:(])(?:manufacturer|hersteller|fabricant|produttore|varenummer|varenr|artikelnummer|artikelnr|art\.?\s*-?\s*nr|item\s+no|item\s+number|product\s+code|sku|ean|upc|gtin|mpn)\b\.?:?/gi;

/** Size words a listing appends ("small Waist Size", "Größe M"): the size lives on the variant, not in the name. */
const TRAILING_SIZE = /\s+(?:(?:extra[\s-]?)?(?:small|medium|large)|xx?s|xx?l|waist\s+size|size|taille|größe|grösse|one\s+size)(?:\s+(?:waist\s+size|size))?\s*$/i;

const words = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);

function overlap(a: string, b: string): number {
  const wa = new Set(words(a));
  const wb = words(b);
  if (!wb.length) return 0;
  return wb.filter((w) => wa.has(w)).length / wb.length;
}

/** "Ei Electronics Ei200MRF-D Funkmodul Ei Electronics Ei200MRF-D" → cut where the opening words come back. */
function cutRepeat(s: string): string {
  const tokens = s.split(" ");
  if (tokens.length < 4) return s;
  const lead = tokens.slice(0, 2).join(" ").toLowerCase();
  for (let i = 2; i <= tokens.length - 2; i++) {
    if (tokens.slice(i, i + 2).join(" ").toLowerCase() === lead) return tokens.slice(0, i).join(" ");
  }
  return s;
}

/**
 * A clean product name from an online listing name: shop labels and suffixes removed, repeats cut, trailing size
 * words dropped. Keeps the model parts a name really has ("Pokémon – Mega Evolution – Ditto Premium Collection").
 */
const LANGUAGE: Record<string, string> = { englisch: "EN", deutsch: "DE", französisch: "FR", franzosisch: "FR", italienisch: "IT", japanisch: "JP", spanisch: "ES" };

export function cleanOnlineName(raw: string | null | undefined): string {
  let s = String(raw ?? "")
    .replace(/\s+/g, " ")
    // Supplier language/variation labels: "— Sprache: Französisch, Variation: Mew" → " – Mew (FR)".
    .replace(/\s*[—–-]?\s*Sprache:\s*([A-Za-zäöüÄÖÜ]+)(?:,\s*Variation:\s*([^,]+))?\s*$/i, (_m, lang: string, variation?: string) => {
      const code = LANGUAGE[lang.toLowerCase()] ?? lang;
      return `${variation ? ` – ${variation.trim()}` : ""} (${code})`;
    })
    // Puzzle piece counts in the listing's language.
    .replace(/\b(\d+)\s+(?:bitar|brikker|stykker|teile|pezzi|piezas|stukjes|palaa)\b/gi, "$1 pièces")
    .replace(LABEL_WORDS, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Segments after " - ", " | ", " ; ": drop the shop name and any segment repeating the first one.
  const parts = s.split(/\s+[|]\s+|\s+[-–—]\s+|\s*;\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const kept = [parts[0]!];
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i]!;
      const last = i === parts.length - 1;
      if (overlap(kept.join(" "), p) >= 0.6) continue; // "… - BRICKshop LEGO 40904 Festive …" repeats the name
      if (last && parts.length > 2 && words(p).length <= 1 && !/\d/.test(p)) continue; // "… - Boardgamer"
      if (/\b(shop|store|boutique|magasin|versand|online)\b/i.test(p) && !/\d/.test(p)) continue;
      kept.push(p);
    }
    s = kept.join(" – ");
  }
  s = cutRepeat(s);
  for (let i = 0; i < 2; i++) s = s.replace(TRAILING_SIZE, "");
  return s
    .replace(/^[\s.,;:\-–—|]+|[\s.,;:\-–—|]+$/g, "")
    .replace(/\s*\.\s*\./g, ".")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when a name cannot title a product page: empty, or nothing left once the brand words are taken out
 * ("SAS MAILLON", "Happy Plugs.", "Konami Digital Entertainment B").
 */
export function isJunkName(name: string | null | undefined, brand?: string | null): boolean {
  const n = String(name ?? "").trim();
  if (!n) return true;
  const tokens = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 || /\d/.test(w));
  const brandWords = new Set(tokens(String(brand ?? "")));
  const rest = tokens(n).filter((w) => !brandWords.has(w) && !/^(sas|sarl|gmbh|ltd|inc|llc|corp|entertainment|digital|company|international)$/.test(w));
  // "ASICS Novablast 5" and "New Balance 9060" are names; a lone word without a number is a company.
  if (rest.length === 0) return true;
  return rest.length === 1 && !/\d/.test(rest[0]!);
}

/**
 * A picture that is only a search-result or listing thumbnail (≈ 90–320 px): SerpAPI result thumbnails, Google
 * "tbn" previews, Amazon search-card renditions. It looks blurred on a product page.
 */
export function isThumbnailUrl(url: string | null | undefined): boolean {
  const u = String(url ?? "").toLowerCase();
  if (!u) return true;
  if (/serpapi\.com\/searches\//.test(u)) return true;
  if (/encrypted-tbn\d*\.gstatic\.com|\.gstatic\.com\/images\?q=tbn|shopping\.googleusercontent\.com/.test(u)) return true;
  // Amazon card renditions: ._AC_UL320_, ._AC_SX148_SY213_QL70_, ._SS64_ …
  const amazon = u.match(/media-amazon\.com\/images\/.*\._[^/]*?(?:ul|sx|sy|ss|sr|sl)(\d{2,4})/);
  if (amazon && Number(amazon[1]) < 500) return true;
  return false;
}

/** Marketplaces and social sites: their photos are someone's listing (hands, floors, watermarks), not the product. */
export function isMarketplaceImage(url: string | null | undefined): boolean {
  return /(?:ebayimg|ebay\.|aliexpress|alicdn|vinted|etsy|pinimg|pinterest|fbcdn|facebook|instagram|ricardo\.ch|tutti\.ch|kleinanzeigen|wallapop|poshmark|mercari|depop|temu|wish\.com|grailed|leboncoin)/i.test(
    String(url ?? "")
  );
}
