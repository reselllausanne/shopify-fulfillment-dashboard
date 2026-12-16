/**
 * Which Shopify category a StockX product belongs in, read from StockX's own
 * category path (`rawJson.categories`, e.g. ["collectibles","figures"]).
 *
 * Every product synced from StockX carries that path (KicksDB and pckt alike),
 * so this never guesses from the title alone and never falls back to
 * "Sneakers": no path, no answer, nothing changes.
 *
 * Each rule gives the category to set (`target`) and the categories already
 * acceptable for that path (`accept`, matched with their descendants). A
 * product already in an accepted category is left alone, so the store's
 * existing choices (Basketball Shoes, Activewear T-Shirts, …) don't churn; only
 * products in the wrong family (a figurine under Sneakers, sunglasses under the
 * generic "Clothing Accessories") get corrected.
 */

const SHOE_FAMILY = ["aa-8", "sg-1-3-5", "sg-1-18-8", "sg-1-1-7", "sg-1-21-12", "sg-1-17-6"];

type Rule = { target: string; accept: string[] };

/** Longest matching path prefix wins. Ids are short Shopify taxonomy ids (gid suffix). */
const RULES: Record<string, Rule> = {
  // ---- Sneakers (StockX "sneakers" department) ----
  sneakers: { target: "aa-8-8", accept: SHOE_FAMILY },
  "sneakers/performance": { target: "aa-8-1", accept: SHOE_FAMILY },

  // ---- Other shoes ----
  shoes: { target: "aa-8", accept: SHOE_FAMILY },
  "shoes/cleats": { target: "sg-1-18-8", accept: ["sg-1-18-8", "sg-1-1-7", "sg-4-7-15", "sg-1-2"] },
  "shoes/slides-and-sandals": { target: "aa-8-6", accept: ["aa-8-6"] },
  "shoes/boots": { target: "aa-8-3", accept: ["aa-8-3"] },
  "shoes/slippers": { target: "aa-8-7", accept: ["aa-8-7"] },
  "shoes/flats": { target: "aa-8-9", accept: ["aa-8-9"] },
  "shoes/heels": { target: "aa-8-10", accept: ["aa-8-10"] },
  "shoes/spikes": { target: "aa-8-1", accept: ["aa-8-1", "sg-1-21-12"] },
  // No Shopify leaf for these: plain "Shoes" (keeps them out of the Sneakers collections).
  "shoes/clogs": { target: "aa-8", accept: ["aa-8-6", "aa-8-7"] },
  "shoes/loafers": { target: "aa-8", accept: ["aa-8-9"] },
  "shoes/oxfords": { target: "aa-8", accept: [] },

  // ---- Apparel ----
  apparel: { target: "aa-1", accept: ["aa-1"] },
  "apparel/tops": { target: "aa-1-13", accept: ["aa-1-1-2", "aa-1-13", "aa-1-1-7"] },
  "apparel/tops/t-shirts": { target: "aa-1-1-2-2", accept: ["aa-1-1-2-2", "aa-1-13-8"] },
  "apparel/tops/hoodies-and-sweatshirts": { target: "aa-1-1-7-2", accept: ["aa-1-1-7", "aa-1-13-13", "aa-1-13-14"] },
  "apparel/tops/shirts": { target: "aa-1-13-7", accept: ["aa-1-13-7", "aa-1-13-5", "aa-1-13-6"] },
  "apparel/tops/jerseys": { target: "ae-2-2-10-1-8", accept: ["ae-2-2-10-1-8", "aa-1-24", "aa-1-1-2", "aa-1-13-8"] },
  "apparel/tops/sweaters-and-knits": { target: "aa-1-13-12", accept: ["aa-1-13-12", "aa-1-13-3", "aa-1-13-14", "aa-1-13-13", "aa-1-1-7"] },
  "apparel/tops/tank-tops": { target: "aa-1-13-9", accept: ["aa-1-13-9", "aa-1-1-2-3"] },
  "apparel/bottoms": { target: "aa-1-12", accept: ["aa-1-12", "aa-1-1-1", "aa-1-14"] },
  "apparel/bottoms/shorts": { target: "aa-1-1-1-3", accept: ["aa-1-1-1-3", "aa-1-14", "aa-1-1-4"] },
  "apparel/bottoms/pants": { target: "aa-1-12", accept: ["aa-1-12", "aa-1-1-1"] },
  "apparel/bottoms/sweatpants": { target: "aa-1-1-1-4", accept: ["aa-1-1-1", "aa-1-12-7"] },
  "apparel/bottoms/jeans": { target: "aa-1-12-4", accept: ["aa-1-12-4"] },
  "apparel/bottoms/leggings-and-tights": { target: "aa-1-1-1-2", accept: ["aa-1-1-1-2", "aa-1-1-1-5", "aa-1-12-8"] },
  "apparel/bottoms/skirts": { target: "aa-1-15", accept: ["aa-1-15", "aa-1-16"] },
  "apparel/bottoms/overalls-and-coveralls": { target: "aa-1-9", accept: ["aa-1-9"] },
  "apparel/outerwear": { target: "aa-1-10", accept: ["aa-1-10", "aa-1-1-8"] },
  "apparel/outerwear/jackets-and-coats": { target: "aa-1-1-8-2", accept: ["aa-1-1-8", "aa-1-10-2"] },
  "apparel/outerwear/vest": { target: "aa-1-10-6", accept: ["aa-1-10-6", "aa-1-1-8"] },
  "apparel/undergarments": { target: "aa-1-8", accept: ["aa-1-8", "aa-1-6", "aa-1-18"] },
  "apparel/undergarments/socks": { target: "aa-1-18", accept: ["aa-1-18"] },
  "apparel/undergarments/underwear": { target: "aa-1-8-3", accept: ["aa-1-8", "aa-1-6"] },
  "apparel/undergarments/bras": { target: "aa-1-6", accept: ["aa-1-6", "aa-1-1-6"] },
  "apparel/other-apparel": { target: "aa-1", accept: ["aa-1"] },
  "apparel/other-apparel/sets-and-bundles": { target: "aa-1-11", accept: ["aa-1-11", "aa-1-1", "aa-1-12", "aa-1-13"] },
  "apparel/other-apparel/track-suits": { target: "aa-1-11", accept: ["aa-1-11", "aa-1-1", "aa-1-12"] },
  "apparel/other-apparel/dresses": { target: "aa-1-4", accept: ["aa-1-4", "aa-1-22"] },
  "apparel/other-apparel/swim": { target: "aa-1-20", accept: ["aa-1-20"] },
  "apparel/other-apparel/pajamas-and-robes": { target: "aa-1-17", accept: ["aa-1-17"] },
  "apparel/other-apparel/bodysuits": { target: "aa-1-13-2", accept: ["aa-1-13-2", "aa-1-6", "aa-1-1-9"] },
  "apparel/other-apparel/dress-suits": { target: "aa-1-19", accept: ["aa-1-19"] },

  // ---- Accessories ----
  accessories: { target: "aa-2", accept: ["aa-2", "aa-4", "aa-5", "aa-6", "lb", "hg", "el"] },
  "accessories/watches": { target: "aa-6-11", accept: ["aa-6-11", "aa-6-12", "aa-6-10"] },
  "accessories/eyewear": { target: "aa-2-27", accept: ["aa-2-27", "hb-3-19"] },
  "accessories/eyewear/optical": { target: "hb-3-19-4", accept: ["hb-3-19", "aa-2-27"] },
  "accessories/eyewear/goggles": { target: "aa-2-27", accept: ["aa-2-27", "sg", "bi-25"] },
  "accessories/headwear": { target: "aa-2-17", accept: ["aa-2-17", "aa-2-18", "aa-2-3", "aa-2-14", "aa-2-12"] },
  "accessories/headwear/caps": { target: "aa-2-17-1", accept: ["aa-2-17"] },
  "accessories/headwear/beanies": { target: "aa-2-17-2", accept: ["aa-2-17"] },
  "accessories/headwear/bucket-hats": { target: "aa-2-17-5", accept: ["aa-2-17"] },
  "accessories/belts": { target: "aa-2-6", accept: ["aa-2-6", "aa-2-5"] },
  "accessories/face-masks": { target: "aa-2-32", accept: ["aa-2-32", "hb-1-26", "aa-2-22", "aa-2-3"] },
  "accessories/other-accessories": { target: "aa-2", accept: ["aa-2", "aa-4", "aa-6", "sg", "hg", "el", "ap"] },
  "accessories/other-accessories/scarves": { target: "aa-2-26", accept: ["aa-2-26", "ae-2-2-10-1-12"] },
  "accessories/other-accessories/gloves": { target: "aa-2-13", accept: ["aa-2-13", "ae-2-2-10-1-5"] },
  "accessories/other-accessories/bandana": { target: "aa-2-4", accept: ["aa-2-4"] },
  "accessories/other-accessories/ties": { target: "aa-2-23", accept: ["aa-2-23"] },
  "accessories/other-accessories/umbrellas": { target: "hg-16-2", accept: ["hg-16", "hg-12-2-8"] },
  "accessories/other-accessories/pet": { target: "ap-2", accept: ["ap"] },
  "accessories/other-accessories/water-bottles": { target: "hg-11-3-11", accept: ["hg-11", "sg-1-13-20"] },
  "accessories/lanyards-and-keychains": { target: "aa-4-1", accept: ["aa-4"] },
  "accessories/lanyards-and-keychains/lanyards": { target: "aa-4-2", accept: ["aa-4"] },
  "accessories/lanyards-and-keychains/bag-charms": { target: "aa-4-8", accept: ["aa-4"] },
  "accessories/jewelry": { target: "aa-6", accept: ["aa-6"] },
  "accessories/jewelry/necklaces": { target: "aa-6-8", accept: ["aa-6-8", "aa-6-5"] },
  "accessories/jewelry/bracelets": { target: "aa-6-3", accept: ["aa-6-3"] },
  "accessories/jewelry/earrings": { target: "aa-6-6", accept: ["aa-6-6"] },
  "accessories/jewelry/rings": { target: "aa-6-9", accept: ["aa-6-9"] },
  "accessories/jewelry/brooches-and-pins": { target: "aa-6-4", accept: ["aa-6-4", "aa-2-24"] },
  "accessories/tech-accessories": { target: "el", accept: ["el"] },
  "accessories/tech-accessories/iphone-cases": { target: "el-4-8-4-2", accept: ["el-4-8-4"] },
  "accessories/home-and-lifestyle": { target: "hg", accept: ["hg", "fr", "me", "ha", "ap", "bi", "sg"] },
  "accessories/home-and-lifestyle/tableware": { target: "hg-11-10", accept: ["hg-11"] },
  "accessories/home-and-lifestyle/blankets-and-pillows": { target: "hg-15-1-4", accept: ["hg-15", "hg-3"] },
  "accessories/home-and-lifestyle/towels": { target: "hg-15", accept: ["hg-15"] },
  "accessories/home-and-lifestyle/decorative-accessories": { target: "hg-3", accept: ["hg", "bi", "ap"] },
  "accessories/home-and-lifestyle/candles-and-home-fragrance": { target: "hg-3-40", accept: ["hg-3-40", "hg-3-34"] },
  "accessories/home-and-lifestyle/furniture": { target: "fr", accept: ["fr"] },
  "accessories/home-and-lifestyle/books-and-magazines": { target: "me-1-3", accept: ["me"] },
  "accessories/wallets-and-card-holders": { target: "aa-5-5", accept: ["aa-5-5", "aa-5-2"] },
  "accessories/wallets-and-card-holders/wallets": { target: "aa-5-5-7", accept: ["aa-5-5", "aa-5-2"] },
  "accessories/wallets-and-card-holders/card-holders": { target: "aa-5-5-2", accept: ["aa-5-5", "aa-5-2"] },
  "accessories/wallets-and-card-holders/key-pouches": { target: "aa-5-5-4", accept: ["aa-5-5"] },
  "accessories/wallets-and-card-holders/coin-pouches": { target: "aa-5-5-3", accept: ["aa-5-5"] },
  "accessories/bags": { target: "aa-5-4", accept: ["aa-5-4", "lb"] },
  "accessories/handbags": { target: "aa-5-4", accept: ["aa-5-4", "lb"] },
  "accessories/bags/backpacks": { target: "lb-1", accept: ["lb-1", "aa-5-4-23", "aa-5-4-17"] },
  "accessories/bags/tote": { target: "lb-13", accept: ["lb-13", "lb-11", "aa-5-4-18"] },
  "accessories/bags/shoulder-bag": { target: "aa-5-4-19", accept: ["aa-5-4"] },
  "accessories/bags/crossbody": { target: "aa-5-4-7", accept: ["aa-5-4"] },
  "accessories/bags/top-handle": { target: "aa-5-4-16", accept: ["aa-5-4", "lb-6"] },
  "accessories/bags/duffle": { target: "lb-6", accept: ["lb-6", "aa-5-4-2"] },
  "accessories/bags/pouches": { target: "lb-3", accept: ["lb-3", "aa-5-4-5", "aa-5-5"] },
  "accessories/bags/belt-bag": { target: "lb-7", accept: ["lb-7", "aa-5-4-22", "aa-5-4-7"] },
  "accessories/bags/messenger": { target: "lb-10", accept: ["lb-10", "aa-5-4-7", "co-1-4-2"] },
  "accessories/bags/travel-accessories": { target: "lb-9", accept: ["lb", "aa-5-5-6"] },
  "accessories/bags/luggage": { target: "lb-12", accept: ["lb-12", "lb-9"] },
  "accessories/bags/clutch": { target: "aa-5-4-5", accept: ["aa-5-4"] },
  "accessories/bags/hobo": { target: "aa-5-4-12", accept: ["aa-5-4"] },
  "accessories/bags/laptop-bags-and-briefcases": { target: "lb-15", accept: ["lb-15", "lb-2"] },

  // ---- Collectibles ----
  collectibles: { target: "ae-2-2", accept: ["ae-2-2", "tg-5", "hg", "me"] },
  "collectibles/toys": { target: "tg-5", accept: ["tg-5"] },
  "collectibles/figures": { target: "tg-5-8-1", accept: ["tg-5-8"] },
  "collectibles/blind-boxes": { target: "tg-5-8-1", accept: ["tg-5-8"] },
  "collectibles/plushes": { target: "tg-5-8-11", accept: ["tg-5-8-11"] },
  "collectibles/skate-decks": { target: "sg-4-16-4-1", accept: ["sg-4-16"] },
  "collectibles/sports-equipment": { target: "ae-2-2-10-1", accept: ["ae-2-2-10", "sg"] },
  "collectibles/homeware": { target: "hg-3", accept: ["hg", "fr"] },
  "collectibles/homeware/art": { target: "hg-3-4-2", accept: ["hg-3-4", "me-1", "ae-2-1", "ae-3-1"] },
  "collectibles/homeware/books": { target: "me-1-3", accept: ["me"] },
  "collectibles/homeware/rugs": { target: "hg-3-57", accept: ["hg-3-57"] },
  "collectibles/homeware/candles": { target: "hg-3-40-2", accept: ["hg-3-40", "hg-3-34"] },
  "collectibles/homeware/clocks": { target: "hg-3-17", accept: ["hg-3-17"] },
  "collectibles/homeware/chairs": { target: "fr-7", accept: ["fr"] },
  "collectibles/prints": { target: "hg-3-4-2-2", accept: ["hg-3-4"] },
  "collectibles/pins-and-keychains": { target: "aa-4-1", accept: ["aa-4", "aa-2-24", "aa-6-4", "ae-2-2-10-1-9"] },
  "collectibles/analog-music": { target: "me-3-6", accept: ["me-3"] },
  "collectibles/comic-books": { target: "ae-2-2-12", accept: ["ae-2-2-12", "me-1"] },
  "collectibles/food-and-consumer-products": { target: "fb-2", accept: ["fb"] },
  "collectibles/other-collectibles": { target: "ae-2-2", accept: ["ae-2-2", "tg-5", "hg", "me"] },

  // ---- Trading cards ----
  "trading-cards": { target: "ae-2-2-3", accept: ["ae-2-2-3"] },

  // ---- Electronics ----
  electronics: { target: "el", accept: ["el", "so", "co"] },
  "electronics/gaming-consoles": { target: "el-19", accept: ["el-19", "el-18"] },
  "electronics/video-games": { target: "so-3", accept: ["so-3"] },
  "electronics/computer-and-gaming-accessories/gaming-controllers": { target: "el-18-5", accept: ["el-18", "el-7-9-12-5"] },
  "electronics/computer-and-gaming-accessories/keyboards": { target: "el-7-9-12-8", accept: ["el-7-9-12-8"] },
  "electronics/computer-and-gaming-accessories/gaming-headsets": { target: "el-2-2-7", accept: ["el-2-2-7"] },
  "electronics/audio": { target: "el-2", accept: ["el-2"] },
  "electronics/audio/headphones": { target: "el-2-2-7-1", accept: ["el-2-2-7"] },
  "electronics/audio/ear-phones": { target: "el-2-2-7-1-3", accept: ["el-2-2-7"] },
  "electronics/audio/speakers": { target: "el-2-2-10", accept: ["el-2-2-10"] },
};

/** Departments StockX uses as the first path element, with the aliases seen in the data. */
const DEPARTMENT_ALIASES: Record<string, string> = {
  "trading cards": "trading-cards",
  "trading-cards": "trading-cards",
};

const SPORTS_CARD_WORDS = /\b(basketball|baseball|football|soccer|hockey|nba|nfl|mlb|nhl|topps|panini|prizm|bowman|donruss|upper deck)\b/i;
const AMERICAN_FOOTBALL_WORDS = /\b(american football|gridiron|nfl|vapor edge|vapor untouchable|force savage|alpha menace|code elite|adizero football)\b/i;

export type StockxClassifyInput = {
  categories?: unknown;
  product_type?: string | null;
  title?: string | null;
  brand?: string | null;
  gender?: string | null;
};

export type StockxCategory = {
  /** StockX path, normalised ("collectibles/figures"). */
  path: string;
  department: string;
  /** Short taxonomy id to set (e.g. "tg-5-8-1"). */
  target: string;
  /** Short taxonomy ids (and their descendants) already acceptable. */
  accept: string[];
  /** Which rule matched (for logs). */
  rule: string;
};

export function stockxCategoryPath(categories: unknown): string[] {
  if (!Array.isArray(categories)) return [];
  const parts = categories
    .map((c) => String(c ?? "").trim().toLowerCase().replace(/\s+/g, "-"))
    .filter(Boolean);
  if (parts.length && DEPARTMENT_ALIASES[parts[0].replace(/-/g, " ")]) parts[0] = DEPARTMENT_ALIASES[parts[0].replace(/-/g, " ")];
  return parts;
}

/** Shopify category for a StockX product, or null when StockX gives no path (then nothing is changed). */
export function classifyStockxCategory(input: StockxClassifyInput): StockxCategory | null {
  const parts = stockxCategoryPath(input.categories);
  if (!parts.length) return null;
  let rule: Rule | undefined;
  let ruleKey = "";
  for (let n = parts.length; n > 0 && !rule; n -= 1) {
    const key = parts.slice(0, n).join("/");
    if (RULES[key]) {
      rule = RULES[key];
      ruleKey = key;
    }
  }
  if (!rule) return null;
  let target = rule.target;
  const title = String(input.title ?? "");
  const brand = String(input.brand ?? "");
  const path = parts.join("/");

  if (ruleKey === "apparel/tops/hoodies-and-sweatshirts") {
    const t = title.toLowerCase();
    if (!/hoodie|hooded/.test(t) && /crewneck|crew neck|sweatshirt|crew\b/.test(t)) target = "aa-1-1-7-4";
  } else if (ruleKey === "shoes/cleats") {
    // StockX files golf, baseball and American-football shoes under "cleats" too:
    // when the title says which, only that category fits (golf shoes out of "Soccer Shoes").
    const sport = /\bgolf\b/i.test(title)
      ? "sg-4-7-15"
      : AMERICAN_FOOTBALL_WORDS.test(title) || /\bTD\b/.test(title)
        ? "sg-1-1-7"
        : /\bMCS\b|baseball/i.test(title)
          ? "sg-1-2"
          : null;
    if (sport) return { path, department: parts[0], target: sport, accept: [sport], rule: ruleKey };
  } else if (ruleKey === "collectibles/toys") {
    if (/lego/i.test(brand) || /\blego\b/i.test(title)) target = "tg-5-7-12";
  } else if (ruleKey === "trading-cards") {
    if (SPORTS_CARD_WORDS.test(title)) target = "ae-2-2-3-4";
  } else if (ruleKey === "apparel/undergarments/underwear") {
    if (/^women/i.test(String(input.gender ?? ""))) target = "aa-1-6";
  }
  return { path, department: parts[0], target, accept: rule.accept, rule: ruleKey };
}

export const TAXONOMY_GID_PREFIX = "gid://shopify/TaxonomyCategory/";

export function shortTaxonomyId(id: string | null | undefined): string {
  return String(id ?? "").replace(TAXONOMY_GID_PREFIX, "").trim();
}

function within(id: string, root: string): boolean {
  return id === root || id.startsWith(`${root}-`);
}

/** True when the product's current category already fits (target or an accepted family). */
export function categoryFits(currentId: string | null | undefined, c: StockxCategory): boolean {
  const id = shortTaxonomyId(currentId);
  if (!id) return false;
  return within(id, c.target) || c.accept.some((root) => within(id, root));
}

const SHOE_TYPES = new Set(["sneakers", "basketball shoes"]);
const PRODUCT_TYPE_LABEL: Record<string, string> = {
  sneakers: "Sneakers",
  streetwear: "Streetwear",
  collectibles: "Collectibles",
  handbags: "Handbags",
  watches: "Watches",
};

/**
 * The store's product type only gets corrected when it contradicts the department
 * (a figurine typed "Sneakers", a hoodie typed "Basketball Shoes"): the type drives
 * collections such as "Toutes nos paires" (type = Sneakers).
 */
export function productTypeFix(currentType: string | null | undefined, c: StockxCategory, stockxType: string | null | undefined): string | null {
  const cur = String(currentType ?? "").trim().toLowerCase();
  const isShoeDept = c.department === "sneakers" || c.department === "shoes";
  if (isShoeDept) return SHOE_TYPES.has(cur) ? null : "Sneakers";
  if (!SHOE_TYPES.has(cur) && cur) return null;
  const fromStockx = PRODUCT_TYPE_LABEL[String(stockxType ?? "").trim().toLowerCase()];
  if (fromStockx && !SHOE_TYPES.has(fromStockx.toLowerCase())) return fromStockx;
  if (c.department === "apparel") return "Streetwear";
  if (c.department === "accessories") return "Streetwear";
  return "Collectibles";
}
