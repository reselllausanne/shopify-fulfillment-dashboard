// Galaxus product classification.
//
// Category paths: galaxus/exports/galaxusCategoryPaths.ts (verify vs Partner Portal export).

import {
  type GalaxusProductKind,
  GALAXUS_CATEGORY_PATHS,
  galaxusCategoryPathForKind,
  defaultGalaxusProductKind,
} from "@/galaxus/exports/galaxusCategoryPaths";
import { classifyWelProductKind } from "@/galaxus/exports/welProductClassification";
import { classifySnowleaderCategoryLabel } from "@/app/lib/snowleaderGalaxusCategories";
import { classifyReicheltGalaxusKind } from "@/app/lib/reicheltGalaxusCategories";
import { classifyNewsoleGalaxusKind } from "@/app/lib/newsoleGalaxusCategories";
import { classifyXntGalaxusKind } from "@/app/lib/xntGalaxusCategories";
import { isNerGearInGarmentSize, nerGearCategoryPath } from "@/galaxus/exports/nerGearCategories";
import { classifyNerGalaxusKind, isNerSizeNeverAShoe, nerKindFromSize, nerSportShoeKind } from "@/app/lib/nerGalaxusCategories";
import { buildLightingDescriptionBits } from "@/galaxus/exports/lightingSpecs";

export type { GalaxusProductKind };

type ClassificationInput = {
  title?: string | null;
  description?: string | null;
  category?: string | null;
  secondaryCategory?: string | null;
  productType?: string | null;
  breadcrumbs?: string[] | null;
  breadcrumbAliases?: string[] | null;
  brand?: string | null;
  sizeRaw?: string | null;
  /** stx | ner | wel | … — drives WEL defaults and supplier-specific rules. */
  supplierKey?: string | null;
  /** WellPlayed Shopify product_type (WEL scraper). */
  supplierProductType?: string | null;
};

function sanitizeText(value?: string | null): string {
  if (!value) return "";
  return String(value).replace(/[™®©]/g, "").replace(/\s+/g, " ").trim();
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, " ");
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max).trim();
}

function normalizeBreadcrumbs(values?: string[] | null): string[] {
  if (!Array.isArray(values)) return [];
  return values.map((item) => sanitizeText(item)).filter(Boolean);
}

function combinedText(input: ClassificationInput): string {
  const breadcrumbText = normalizeBreadcrumbs(input.breadcrumbs).join(" ");
  const parts = [
    sanitizeText(input.title ?? ""),
    sanitizeText(stripHtml(input.description ?? "")),
    sanitizeText(input.category ?? ""),
    sanitizeText(input.secondaryCategory ?? ""),
    sanitizeText(input.productType ?? ""),
    sanitizeText(input.supplierProductType ?? ""),
    breadcrumbText,
  ];
  return parts.join(" ").toLowerCase();
}

const FOOTWEAR_RE =
  /\b(sneaker|samba|gazelle|campus|superstar|jordan|dunk|air ?max|yeezy|asics|new ?balance|salomon|shoe|shoes|trainer)\b/i;
/** Running / trail models StockX files under "sneakers" → Sport > Running > Laufschuhe. */
const RUNNING_SHOE_RE =
  /\b(gel-?(nimbus|kayano|cumulus|pulse)|cloud(flow|monster|surfer|runner|swift|boom)|speedgoat|clifton|bondi|pegasus|vomero|invincible|alphafly|vaporfly|adizero (evo|adios|boston|takumi)|fuelcell rebel|endorphin|glycerin|wave rider|hoka .*challenger)\b/i;
/** Running lines only read under the StockX "performance" leaf ("Brooks Ghost 16", "Norda 001A"), never under "lifestyle". */
const PERFORMANCE_RUNNING_RE =
  /\b(brooks (ghost|adrenaline|launch|hyperion|revel|anthem|cascadia|catamount|caldera)|norda 00\d\w*|gt-?2000|novablast|superblast|metaspeed|magic ?speed|fuelcell (supercomp|sc elite|speedrift)|cloud(ultra|vista|venture|stratus|eclipse)|norvan|kinvara|mythos blushield)\b/i;
const HOODIE_TITLE_RE = /\b(hoodie|hooded sweat\w*|sweatshirt|crewneck|pullover)\b/i;
/** "Short Sleeve Crewneck Classic Fit T-shirt": the crew neck of a tee is not a sweatshirt. */
const TEE_NOUN_RE = /\b(tee|t-?shirt)\b/i;
/** "Boxer Brief Shorts" under a generic apparel alias is underwear, not Shorts. */
const BOXER_TITLE_RE = /\b(boxers?|boxer briefs?|briefs?|underwear)\b/i;
const FOOTBALL_BOOT_RE =
  /\b(predator|f50|copa (pure|mundial|icon)|mercurial|phantom (gx|luna|nemesis)|tiempo|x crazyfast|firm ground|artificial grass|soft ground)\b/i;
/** Soccer stud codes / lines, only read under the StockX "cleats" leaf ("Puma Ultra Pro FG/AG", "adidas World Cup Cleats"). */
const CLEATS_STUD_CODE_RE = /(?:^|[\s/])(?:FG|AG|MG|HG|TF)(?=$|[\s/])/;
const CLEATS_FOOTBALL_LINE_RE =
  /\b(world cup cleats?|morelia|hypervenom|superfly|king (ultimate|pro|match)|puma (ultra|future)|nike phantom)\b/i;
const CLEATS_OTHER_SPORT_RE = /\b(rugby|golf|baseball|softball|lacrosse|track|spikes?)\b/i;
const COLLECTIBLE_FIGURE_RE =
  /\b(bearbrick|be@rbrick|vinyl figure|action figure|figurine|youtooz|kaws|medicom|funko|statue|collectible figure|blind box)\b/i;
const GLOVE_TITLE_RE = /\b(gloves?|mittens?|handschuhe?)\b/i;
const BELT_TITLE_RE = /\b(belt|gürtel|ceinture)\b/i;
const SCARF_TITLE_RE = /\b(scarf|scarves|schal|écharpe)\b/i;
const BALACLAVA_TITLE_RE = /\b(balaclava|neck ?warmer|neck gaiter|face mask|sturmhaube)\b/i;
const FLIP_FLOP_TITLE_RE = /\b(flip[- ]?flops?|thongs?)\b/i;
const ADILETTE_RE = /\badilette\b/i;
// "Short Sleeve T-shirt" / "Short-Sleeve Polo" name a sleeve length, not shorts.
const SHORTS_RE = /\b(shorts|short(?![- ]?sleeves?\b)|sweatshorts?|sweat short)\b/i;
const APPAREL_RE =
  /\b(hoodie|sweatshirt|crewneck|tee|t-shirt|shirt|jogger|jacket|pullover|sweater|track ?pant|essentials|jersey|polo)\b/i;
const KNIT_TOP_RE = /\b(hoodie|hooded|sweatshirt|crewneck|sweater|pullover|fleece|cardigan)\b/i;
const TSHIRT_RE = /\b(tee|t-shirt|tshirt|jersey|polo|tank ?top|singlet|top)\b/i;
const BUTTON_SHIRT_RE = /\b(button[- ]?(down|up)|oxford shirt|flannel shirt|dress shirt)\b/i;
const VEST_RE = /\b(vest|gilet|bodywarmer)\b/i;
const WINTER_JACKET_RE = /\b(puffer|down jacket|parka|winter jacket|insulated jacket)\b/i;
const RAIN_JACKET_RE = /\b(rain ?jacket|raincoat|waterproof jacket|shell jacket)\b/i;
const LIGHT_JACKET_RE = /\b(jacket|windbreaker|coach jacket|bomber|track ?top|anorak|coat)\b/i;
const BACKPACK_RE = /\b(backpack|rucksack|bookbag|daypack)\b/i;
const BAG_RE = /\b(bag|tote|duffel|duffle|gym ?bag|crossbody|sling ?bag|messenger ?bag|handbag|bum ?bag|fanny ?pack|waist ?bag)\b/i;
// Do NOT match bare "magnet" — NB colorways ("Grey Matter Magnet") and fridge magnets
// ("Sneakers Magnet") must not become Smartphone Zubehör. Phone locks still match via
// the brick / phone / distraction / "magnet mount".
const PHONE_RE =
  /\b(phone|smartphone|ios|android|screen ?time|digital detox|nfc|magnet mount|distraction|app store|google play|the brick|getbrick|phone blocker|unbrick|bricked)\b/i;
const DECORATIVE_MAGNET_RE =
  /\b(fridge ?magnet|refrigerator ?magnet|kühlschrankmagnet|sneakers? magnet|shoe magnet|deko[- ]?magnet)\b/i;
const POOL_ROBOT_RE =
  /\b(pool|pool cleaner|pool cleaning|pool robot|poolroboter|poolskimmer|skimmer|robotic pool|swimming pool|piscine|solar ?panel)\b/i;
const TUMBLER_RE = /\b(tumbler|quencher|thermos|water bottle|hip flask)\b/i;
const CAMERA_RE = /\b(camera|camcorder|powershot|dslr|mirrorless|digicam|action camera)\b/i;
const HEADPHONE_RE = /\b(airpods?|headphones?|earbuds?|earphones?|in-?ear|over-?ear)\b/i;
const CHARGER_RE = /\b(magsafe|power ?bank|charger|charging station|wireless charger)\b/i;
const CONSOLE_RE = /\b(playstation|xbox|nintendo switch|games console|retro console|\bn64\b|\bconsole\b)\b/i;
const CONTROLLER_RE = /\b(dualsense|dualshock|controller|gamepad|joy-?con)\b/i;
const LEGO_RE = /\b(lego set|lego duplo|building block|construction toy)\b/i;
/** Soft toys / stuffed animals (Jellycat et al.). Not art figures (Bearbrick / KAWS hard). */
const PLUSH_RE =
  /\b(plushieverse|plush(?:ie)?s?|soft ?toys?|stuffed (?:animal|toy)|kuscheltiere?|stofftiere?|peluches?|doudous?)\b/i;
/** Wallet / garment words: "Pokémon wallet", "Plush neck warmer" are merch, not toys. */
const TOY_CARRIER_RE =
  /\b(wallets?|purses?|coin purse|crossbody|waist bags?|neck warmers?|tour de cou|balaclavas?|pyjamas?|pajamas?|poncho|mittens?|neoprene|loose set|clogs?|flip[- ]?flops?|sunglasses)\b/i;
const TRADINGCARD_RE = /\b(trading card|booster box|blaster box|card box|elite trainer box|pokemon|pokémon|tcg)\b/i;
const STICKER_RE = /\bstickers?\b/i;
/** NeeDoh and other squishies: StockX files them under « toys » (→ LEGO) or « collectibles » (→ Sammelkarten). */
const FIDGET_TOY_RE = /\b(fidget|squishy|squishies)\b/i;
const SKATEBOARD_RE = /\b(skateboard|skate deck|grip tape)\b/i;
const WATCH_RE = /\b(wristwatch|moonswatch|chronograph|smartwatch|watch)\b/i;
const CAP_RE = /\b(5-?panel|snapback|dad cap|truck ?cap|fitted cap)\b/i;
const HAT_RE = /\b(beanie|toque|bobble hat|bucket hat|fitted hat|hat)\b/i;
const SOCKS_RE = /\b(socks?|no-?show socks)\b/i;
const TROUSERS_RE = /\b(trousers?|jeans|sweatpants?|joggers?|cargo pants|chinos?|\bpant\b|\bpants\b)\b/i;
const UNDERWEAR_RE = /\b(boxer|boxer briefs|underwear|briefs|trunks)\b/i;
const BOOTS_RE = /\b(boots?|neumel|timberland)\b/i;
const SLIPPERS_RE = /\b(slipper|slippers|tazz|tasman|clog|mule|hausschuh)\b/i;
const SANDALS_RE = /\b(sandal|sandals|slide|slides)\b/i;

const STOCKX_ALIAS_TO_KIND: Record<string, GalaxusProductKind> = {
  sneakers: "sneakers",
  shoes: "sneakers",
  footwear: "sneakers",
  clogs: "slippers",
  // StockX leaf aliases (breadcrumb level 2/3). Without them every boot, sandal and loafer under
  // "shoes" shipped as Sneakers and every accessory under "accessories" as Cap.
  boots: "boots",
  "slides-and-sandals": "sandals",
  loafers: "halbschuhe",
  oxfords: "halbschuhe",
  "t-shirts": "apparel",
  tshirts: "apparel",
  tee: "apparel",
  hoodies: "pullover",
  hoodie: "pullover",
  "hoodies-and-sweatshirts": "pullover",
  "sweaters-and-knits": "pullover",
  "jackets-and-coats": "light_jacket",
  vest: "vest",
  sweatshirts: "pullover",
  sweatshirt: "pullover",
  crewneck: "pullover",
  shirts: "apparel",
  shirt: "apparel",
  polos: "apparel",
  polo: "apparel",
  tank: "apparel",
  tops: "apparel",
  jerseys: "apparel",
  pants: "trousers",
  trousers: "trousers",
  jeans: "trousers",
  joggers: "trousers",
  sweatpants: "apparel",
  sweatpant: "apparel",
  shorts: "shorts",
  outerwear: "apparel",
  jacket: "apparel",
  jackets: "apparel",
  activewear: "apparel",
  clothing: "apparel",
  apparel: "apparel",
  streetwear: "apparel",
  bottoms: "trousers",
  underwear: "underwear",
  socks: "socks",
  sock: "socks",
  accessories: "cap",
  hats: "cap",
  hat: "hat",
  cap: "cap",
  caps: "cap",
  beanies: "beanie",
  "bucket-hats": "hat",
  sunglasses: "sunglasses",
  watches: "watch",
  gloves: "gloves",
  scarves: "scarf",
  belts: "belt",
  bag: "bag",
  bags: "bag",
  backpack: "backpack",
  backpacks: "backpack",
  wallet: "bag",
  toys: "lego",
  collectibles: "tradingcard",
  lego: "lego",
  plush: "plush",
  "soft toys": "plush",
  "trading-cards": "tradingcard",
  "trading cards": "tradingcard",
  pokemon: "tradingcard",
};

const BRAND_CATEGORY: Record<string, GalaxusProductKind> = {
  stanley: "tumbler",
  sprayground: "backpack",
  canon: "camera",
  swatch: "watch",
  lego: "lego",
  jellycat: "plush",
  pokemon: "tradingcard",
  "pokémon": "tradingcard",
  topps: "tradingcard",
  analogue: "console",
  "united states mint": "coin",
  "new era": "cap",
};

function normalizeAlias(value?: string | null): string {
  return sanitizeText(value ?? "").toLowerCase();
}

export function classifyFromBreadcrumbAliases(
  aliases?: string[] | null
): GalaxusProductKind | null {
  if (!Array.isArray(aliases) || aliases.length === 0) return null;
  for (let i = aliases.length - 1; i >= 0; i -= 1) {
    const alias = normalizeAlias(aliases[i]);
    if (!alias) continue;
    const kind = STOCKX_ALIAS_TO_KIND[alias];
    if (kind) return kind;
  }
  return null;
}

/** Most specific StockX breadcrumb alias ("lifestyle", "performance", "cleats", "t-shirts", …). */
function leafBreadcrumbAlias(aliases?: string[] | null): string {
  if (!Array.isArray(aliases)) return "";
  for (let i = aliases.length - 1; i >= 0; i -= 1) {
    const alias = normalizeAlias(aliases[i]);
    if (alias) return alias;
  }
  return "";
}

function classifyFromProductType(value?: string | null): GalaxusProductKind | null {
  const alias = normalizeAlias(value);
  if (!alias) return null;
  return STOCKX_ALIAS_TO_KIND[alias] ?? null;
}

const NUMERIC_EU_SIZE_RE = /^(?:EU\s+)?\d{1,2}(?:[.,]\d+)?(?:\s+\d\s*\/\s*\d)?$/i;

function classifyFromSizeRaw(sizeRaw?: string | null): GalaxusProductKind | null {
  const trimmed = String(sizeRaw ?? "").trim();
  if (!trimmed) return null;
  if (NUMERIC_EU_SIZE_RE.test(trimmed)) return "sneakers";
  if (/^(XXS|XS|S|M|L|XL|XXL|XXXL|2XL|3XL)$/i.test(trimmed)) return "apparel";
  return null;
}

/** A garment size as the NER shops write it: "8YEARS", "9-10YEARS", "12-18MONTHS", "104CM", "164", "S(128-137)", "4XL". */
const NER_GARMENT_SIZE_RE =
  /^(?:\d{1,2}(?:-\d{1,2})?(?:YEARS?|MONTHS?)(?:-\d{1,2}(?:YEARS?|MONTHS?))?|\d{2,3}(?:-\d{2,3})?CM|1[0-8]\d(?:[-/]1[0-8]\d)?|(?:\d?X{0,4}[SL]|M)(?:\(.+\))?)$/i;

/** A garment size without a noun: clothes, except the packs Osprey sells in S/M and tights in "20 DEN". */
function nerGarmentKind(input: ClassificationInput): GalaxusProductKind {
  const kind = nerKindFromSize(input);
  if (kind === "unknown") return isNerGearInGarmentSize({ title: input.title, brand: input.brand }) ? "unknown" : "apparel";
  return kind === "sneakers" ? "apparel" : kind;
}

/** UGG seasonal footwear — STX/NER via StockX, not generic sneakers path. */
function classifyUggFootwearKind(title?: string | null): GalaxusProductKind {
  const text = sanitizeText(title).toLowerCase();
  if (!text) return "boots";
  if (SLIPPERS_RE.test(text)) return "slippers";
  if (SANDALS_RE.test(text)) return "sandals";
  if (BOOTS_RE.test(text)) return "boots";
  return "boots";
}

const FOOTWEAR_KINDS = new Set<GalaxusProductKind>([
  "sneakers",
  "football_boots",
  "ballerinas",
  "espadrilles",
  "pumps",
  "slippers",
  "boots",
  "halbschuhe",
  "hiking_boots",
  "sandals",
  "flip_flops",
  "ski_boots",
  "langlauf_boots",
  "snowboard_boots",
  "running_shoes",
  "trail_shoes",
  "climbing_shoes",
  "bike_shoes",
  "golf_shoes",
  "tennis_shoes",
  "indoor_shoes",
  "water_shoes",
  "rain_boots",
]);

const CLOTHING_SIZE_KINDS = new Set<GalaxusProductKind>([
  "apparel",
  "arm_warmers",
  "light_jacket",
  "shorts",
  "trousers",
  "underwear",
  "socks",
  "sport_socks",
  "outdoor_jacket",
  "rain_jacket",
  "winter_jacket",
  "running_jacket",
  "bike_jacket",
  "bike_jersey",
  "swim_trunks",
  "swimsuit",
  "outdoor_pants",
  "bike_pants",
  "outdoor_shirt",
  "functional_shirt",
  "pullover",
  "tshirt",
  "hemd",
  "vest",
  "base_layer_top",
  "base_layer_bottom",
  "ski_jacket",
  "langlauf_jacket",
  "ski_pants",
  "langlauf_pants",
  "ski_gloves",
  "beanie",
  "headband",
  "cap",
  "hat",
  "gaiters",
  "sport_bra",
  "ski_mask",
  "dress",
  "gloves",
  "scarf",
  "belt",
  "skirt",
  "blouse",
  "jeans",
  "coat",
  "suit",
  "jumpsuit",
  "bodysuit",
  "bikini",
  "bra",
  "pajama",
  "hosiery",
]);

export function requiresGalaxusSizeSpec(kind: GalaxusProductKind): boolean {
  return (
    FOOTWEAR_KINDS.has(kind) ||
    CLOTHING_SIZE_KINDS.has(kind) ||
    kind === "ski" ||
    kind === "langlauf_ski" ||
    kind === "ski_poles" ||
    kind === "hiking_poles" ||
    kind === "snowboard"
  );
}

const LENGTH_CM_KINDS = new Set<GalaxusProductKind>([
  "ski",
  "langlauf_ski",
  "ski_poles",
  "hiking_poles",
  "snowboard",
]);

export function isGalaxusLengthCmKind(kind: GalaxusProductKind): boolean {
  return LENGTH_CM_KINDS.has(kind);
}

/**
 * StockX breadcrumb / productType aliases are coarse ("sneakers", "apparel"). Galaxus rejects
 * those as "Product Type assignment is missing" when the title is clearly a slide, clog,
 * running shoe, jacket, hoodie, shorts or pants (AssortmentErrors 2026-11-26). Refine by title.
 */
function refineGenericKindByTitle(kind: GalaxusProductKind, title: string, leafAlias = ""): GalaxusProductKind {
  if (!title) return kind;
  if ((kind === "lego" || kind === "tradingcard") && FIDGET_TOY_RE.test(title)) return "fidget_toy";
  if (kind === "cap") {
    // StockX "accessories" alias lands every accessory in Cap — send obvious non-caps elsewhere.
    if (GLOVE_TITLE_RE.test(title)) return "gloves";
    if (BELT_TITLE_RE.test(title)) return "belt";
    if (SCARF_TITLE_RE.test(title)) return "scarf";
    if (BALACLAVA_TITLE_RE.test(title)) return "ski_mask";
    return kind;
  }
  if (kind === "tradingcard") {
    // StockX "collectibles" alias → Sammelkarten; figures / vinyl / Bearbrick are not cards.
    if (COLLECTIBLE_FIGURE_RE.test(title)) return "collectible_figure";
    return kind;
  }
  if (kind === "sandals") {
    // StockX "slides-and-sandals" leaf: thongs and clogs/mules keep their own leaf, the rest is Sandalen.
    if (FLIP_FLOP_TITLE_RE.test(title)) return "flip_flops";
    if (SLIPPERS_RE.test(title) && !SANDALS_RE.test(title) && !ADILETTE_RE.test(title)) return "slippers";
    return kind;
  }
  if (kind === "light_jacket") {
    // StockX "jackets-and-coats" leaf: an "Atom Hoodie" / "Hoodie Jacket" filed there is a jacket, not a pullover.
    if (VEST_RE.test(title)) return "vest";
    if (WINTER_JACKET_RE.test(title)) return "winter_jacket";
    if (RAIN_JACKET_RE.test(title)) return "rain_jacket";
    return kind;
  }
  if (kind === "sneakers") {
    if (FOOTBALL_BOOT_RE.test(title)) return "football_boots";
    if (
      leafAlias === "cleats" &&
      (CLEATS_STUD_CODE_RE.test(title) || CLEATS_FOOTBALL_LINE_RE.test(title)) &&
      !CLEATS_OTHER_SPORT_RE.test(title)
    ) {
      return "football_boots";
    }
    if (RUNNING_SHOE_RE.test(title)) return "running_shoes";
    if (leafAlias === "performance" && PERFORMANCE_RUNNING_RE.test(title)) return "running_shoes";
    if (FLIP_FLOP_TITLE_RE.test(title)) return "flip_flops";
    if (SANDALS_RE.test(title) || ADILETTE_RE.test(title)) return "sandals";
    if (SLIPPERS_RE.test(title)) return "slippers";
    return kind;
  }
  if (kind === "apparel") {
    if (HOODIE_TITLE_RE.test(title) && !TEE_NOUN_RE.test(title)) return "pullover";
    if (VEST_RE.test(title)) return "vest";
    if (WINTER_JACKET_RE.test(title)) return "winter_jacket";
    if (RAIN_JACKET_RE.test(title)) return "rain_jacket";
    if (LIGHT_JACKET_RE.test(title)) return "light_jacket";
    if (BOXER_TITLE_RE.test(title) && !TEE_NOUN_RE.test(title)) return "underwear";
    if (SHORTS_RE.test(title)) return "shorts";
    if (TROUSERS_RE.test(title)) return "trousers";
    return kind;
  }
  return kind;
}

/**
 * A warehouse catalogue row (supplier whs) may name its kind itself: supplierProductType « kind:<kind> », written by
 * lib/warehouseCatalog/plan.ts when the title alone does not say what the product is.
 */
export const WAREHOUSE_KIND_PREFIX = "kind:";
export function warehouseKindFromType(supplierProductType: string | null | undefined): GalaxusProductKind | null {
  const m = /^kind:([a-z0-9_]+)$/.exec(String(supplierProductType ?? "").trim().toLowerCase());
  if (!m || m[1] === "unknown") return null;
  return Object.prototype.hasOwnProperty.call(GALAXUS_CATEGORY_PATHS, m[1]) ? (m[1] as GalaxusProductKind) : null;
}

export function classifyGalaxusProductKind(input: ClassificationInput): GalaxusProductKind {
  let kind = classifyKind(input);
  // "Brn Cargo basket" in one size: whatever word matched, it is not worn on a foot.
  if (String(input.supplierKey ?? "").toLowerCase() !== "ner") {
    // "Jordan 5 Retro Low Golf Grape Ice" is a golf shoe; "Golf Le Fleur" and "Golf Wang" are Tyler, the Creator.
    const golf = kind === "sneakers" && /\bgolf\b(?! ?(?:le ?fleur|wang))/i.test(String(input.title ?? "")) && !/\bgolf (?:le fleur|wang)\b/i.test(String(input.title ?? ""));
    return golf ? "golf_shoes" : kind;
  }
  // The word of the title says "not clothes" but no category fits ("Barts Fur earmuffs"): the maker and the size decide.
  if (kind === "unknown" && nerGearCategoryPath({ title: input.title, brand: input.brand }) === null) kind = nerKindFromSize(input);
  if (SPORT_SHOE_CANDIDATES.has(kind) && !isNerSizeNeverAShoe(input.sizeRaw)) {
    return nerSportShoeKind(String(input.title ?? ""), input.brand) ?? kind;
  }
  if (FOOTWEAR_KINDS.has(kind) && isNerSizeNeverAShoe(input.sizeRaw)) return nerKindFromSize(input);
  // "New Balance U2010 753 Grey Day Pack" in 44.5 is a shoe with a colour name.
  if (NEVER_IN_SHOE_SIZES.has(kind) && /^(?:1[6-9]|[2-4]\d)[.,]5$|^(?:3[5-9]|4[0-8])$/.test(String(input.sizeRaw ?? "").trim())) {
    return /\bslides?\b/i.test(String(input.title ?? "")) ? "sandals" : "sneakers";
  }
  return kind;
}

/** Where a sport shoe lands when only its noun is read ("Chaussons d'escalade" are not house shoes). */
const SPORT_SHOE_CANDIDATES = new Set<GalaxusProductKind>(["sneakers", "slippers", "boots", "halbschuhe", "running_shoes"]);

const NEVER_IN_SHOE_SIZES = new Set<GalaxusProductKind>([
  "backpack", "bag", "waist_bag", "duffel", "handbag", "suitcase", "pack_sack", "scarf", "tie", "umbrella", "necklace", "pendant",
  "earrings", "bracelet", "cufflinks", "shoe_care", "watch_strap", "unknown", "watch", "pool_robot",
]);

function classifyKind(input: ClassificationInput): GalaxusProductKind {
  const supplierKey = String(input.supplierKey ?? "").toLowerCase();
  const brand = sanitizeText(input.brand ?? "").toLowerCase();

  // Companys and Tally Weijl: the category was decided when the shop was read (app/lib/scrapedShopKinds.ts), never guessed here.
  if (supplierKey === "cpy" || supplierKey === "tly") return warehouseKindFromType(input.supplierProductType) ?? "unknown";

  if (supplierKey === "whs") {
    const named = warehouseKindFromType(input.supplierProductType);
    if (named) return named;
  }

  if (supplierKey === "wel") {
    return classifyWelProductKind({
      title: input.title,
      brand: input.brand,
      supplierProductType: input.supplierProductType,
    });
  }

  if (supplierKey === "xnt") {
    return classifyXntGalaxusKind({
      title: input.title,
      brand: input.brand,
      supplierProductType: input.supplierProductType,
    });
  }

  if (supplierKey === "snl") {
    const fromCategory = classifySnowleaderCategoryLabel(input.supplierProductType);
    if (fromCategory) return fromCategory;
  }

  if (supplierKey === "nso") {
    const fromNewsole = classifyNewsoleGalaxusKind({
      title: input.title,
      categories: input.supplierProductType?.split(" > ").filter(Boolean),
      brand: input.brand,
    });
    if (fromNewsole) return fromNewsole;
  }

  if (supplierKey === "ner") {
    const fromNer = classifyNerGalaxusKind({ title: input.title, brand: input.brand });
    if (fromNer) return fromNer;
  }

  if (supplierKey === "rei") {
    const fromReichelt = classifyReicheltGalaxusKind({
      breadcrumbs: input.breadcrumbs,
      title: input.title,
      supplierProductType: input.supplierProductType,
    });
    if (fromReichelt) return fromReichelt;
    return "unknown";
  }

  if (brand && BRAND_CATEGORY[brand]) {
    const brandKind = BRAND_CATEGORY[brand];
    // Pokémon / Jellycat-style brand → toy kind, except wallets, bags-on-body, garments.
    const merch = (brandKind === "tradingcard" || brandKind === "plush") && TOY_CARRIER_RE.test(combinedText(input));
    if (!merch) return brandKind;
  }
  if (brand === "ugg") return classifyUggFootwearKind(input.title);

  const leafAlias = leafBreadcrumbAlias(input.breadcrumbAliases);
  const refineSneakers = (kind: GalaxusProductKind): GalaxusProductKind =>
    refineGenericKindByTitle(kind, sanitizeText(input.title ?? ""), leafAlias);

  const byBreadcrumb = classifyFromBreadcrumbAliases(input.breadcrumbAliases);
  if (byBreadcrumb) return refineSneakers(byBreadcrumb);

  const byProductType = classifyFromProductType(input.productType);
  if (byProductType) return refineSneakers(byProductType);

  const text = combinedText(input);
  if (!text) {
    if (supplierKey === "ner") return nerKindFromSize(input);
    return classifyFromSizeRaw(input.sizeRaw) ?? defaultGalaxusProductKind(supplierKey);
  }

  if (SHORTS_RE.test(text)) return "shorts";
  if (BACKPACK_RE.test(text)) return "backpack";
  if (BAG_RE.test(text)) return "bag";
  if (TUMBLER_RE.test(text)) return "tumbler";
  if (CAMERA_RE.test(text)) return "camera";
  if (HEADPHONE_RE.test(text)) return "headphone";
  if (CHARGER_RE.test(text)) return "charger";
  // Controllers before consoles: "PlayStation 5 DualSense …" matches both; keep as controller.
  if (CONTROLLER_RE.test(text)) return "controller";
  if (CONSOLE_RE.test(text)) return "console";
  if (LEGO_RE.test(text)) return "lego";
  // Before footwear / default sneakers — StockX plush titles otherwise fall into Mode.
  const toyCarrier = TOY_CARRIER_RE.test(text);
  if (PLUSH_RE.test(text) && !toyCarrier) return "plush";
  // Sized "Pokémon" rows are collab sneakers / apparel (adidas, Puma, Levi's), not cards.
  if (TRADINGCARD_RE.test(text) && !toyCarrier && !classifyFromSizeRaw(input.sizeRaw)) return "tradingcard";
  if (STICKER_RE.test(text)) return "sticker";
  if (SKATEBOARD_RE.test(text)) return "skateboard";
  if (WATCH_RE.test(text)) return "watch";
  if (CAP_RE.test(text)) return "cap";
  if (HAT_RE.test(text)) return "hat";
  if (SOCKS_RE.test(text)) return "socks";
  if (TROUSERS_RE.test(text)) return "trousers";
  if (UNDERWEAR_RE.test(text)) return "underwear";
  if (POOL_ROBOT_RE.test(text)) return "pool_robot";
  if (DECORATIVE_MAGNET_RE.test(text)) return "home_accessory";
  if (PHONE_RE.test(text)) return "phone";
  if (SLIPPERS_RE.test(text)) return "slippers";
  if (SANDALS_RE.test(text)) return "sandals";
  if (BOOTS_RE.test(text)) return "boots";
  if (FOOTWEAR_RE.test(text)) return "sneakers";
  if (BUTTON_SHIRT_RE.test(text)) return "hemd";
  if (VEST_RE.test(text)) return "vest";
  if (WINTER_JACKET_RE.test(text)) return "winter_jacket";
  if (RAIN_JACKET_RE.test(text)) return "rain_jacket";
  if (KNIT_TOP_RE.test(text)) return "pullover";
  if (LIGHT_JACKET_RE.test(text)) return "light_jacket";
  if (TSHIRT_RE.test(text)) return "tshirt";
  if (APPAREL_RE.test(text)) return "apparel";

  // No noun known ("… set", "… suit"): a garment size is enough to keep it out of the sneakers default.
  if (supplierKey === "ner") {
    return NER_GARMENT_SIZE_RE.test(String(input.sizeRaw ?? "").trim()) ? nerGarmentKind(input) : nerKindFromSize(input);
  }
  return classifyFromSizeRaw(input.sizeRaw) ?? defaultGalaxusProductKind(supplierKey);
}

/** Official path of a NER article that is neither clothes nor shoes (glasses, phone case, helmet); null otherwise. */
export function nerGearPath(input: ClassificationInput): string | null {
  if (String(input.supplierKey ?? "").toLowerCase() !== "ner" || classifyGalaxusProductKind(input) !== "unknown") return null;
  return nerGearCategoryPath({ title: input.title, brand: input.brand });
}

/** A NER article nobody can name from its title. The path of "unknown" is Sneakers: the product file must not say that. */
export function isNerWithoutCategory(input: ClassificationInput): boolean {
  return String(input.supplierKey ?? "").toLowerCase() === "ner" && classifyGalaxusProductKind(input) === "unknown" && !nerGearPath(input);
}

export function isFootwearKind(kind: GalaxusProductKind): boolean {
  return FOOTWEAR_KINDS.has(kind);
}

export function resolveGalaxusProductCategoryPath(input: ClassificationInput): string {
  const kind = classifyGalaxusProductKind(input);
  return (kind === "unknown" ? nerGearPath(input) : null) ?? galaxusCategoryPathForKind(kind, input.supplierKey);
}

export function resolveGalaxusDescription(input: {
  description?: string | null;
  title?: string | null;
  brand?: string | null;
  category?: string | null;
  secondaryCategory?: string | null;
  productType?: string | null;
  breadcrumbs?: string[] | null;
  breadcrumbAliases?: string[] | null;
  sizeRaw?: string | null;
  supplierKey?: string | null;
  supplierProductType?: string | null;
}): string {
  const existing = sanitizeText(stripHtml(input.description ?? ""));
  if (existing) return truncate(existing, 4000);

  const title = sanitizeText(input.title ?? "");
  const brand = sanitizeText(input.brand ?? "");
  const kind = classifyGalaxusProductKind({
    title,
    brand,
    category: input.category,
    secondaryCategory: input.secondaryCategory,
    productType: input.productType,
    breadcrumbs: input.breadcrumbs,
    breadcrumbAliases: input.breadcrumbAliases,
    sizeRaw: input.sizeRaw,
    supplierKey: input.supplierKey,
    supplierProductType: input.supplierProductType,
  });
  const subject = title || "Product";
  const prefix = brand ? `${subject} by ${brand}` : subject;

  // Neither clothes nor shoes: the last line of this function would call it "Lifestyle sneakers".
  if (kind === "unknown" && String(input.supplierKey ?? "").toLowerCase() === "ner") return `${prefix}. Brand-new item.`;
  if (kind === "boardgame" || kind === "cardgame" || kind === "rpg") {
    return `${prefix}. Tabletop game for players and collectors, sealed in original packaging.`;
  }
  if (kind === "miniature") return `${prefix}. Miniatures game product for hobbyists and collectors.`;
  if (kind === "game_accessory" || kind === "dice" || kind === "playmat") {
    return `${prefix}. Game accessory designed for tabletop and card games.`;
  }
  if (kind === "tradingcard") {
    return `${prefix}. Trading card product for collectors, sealed in original packaging.`;
  }
  if (kind === "slippers" || kind === "boots" || kind === "sandals") {
    return `${prefix}. Comfortable footwear with durable construction for everyday wear.`;
  }
  if (kind === "shorts") return `${prefix}. Everyday shorts with comfortable fit and versatile styling.`;
  if (kind === "apparel") return `${prefix}. Casual apparel piece designed for daily wear and comfort.`;
  if (kind === "backpack") {
    return `${prefix}. Functional backpack with durable construction and organized compartments for everyday carry.`;
  }
  if (kind === "bag") return `${prefix}. Versatile bag designed for everyday use with practical storage and durable materials.`;
  if (kind === "phone") return `${prefix}. Smartphone accessory designed to support focus and reduce distractions.`;
  if (kind === "pool_robot") {
    return `${prefix}. Intelligent robotic pool cleaner designed for autonomous surface cleaning with app control and high-capacity debris collection.`;
  }
  if (kind === "camera") return `${prefix}. Digital camera capturing high-resolution photos and video with versatile shooting modes.`;
  if (kind === "tumbler") {
    return `${prefix}. Insulated tumbler keeping drinks cold for hours, designed for everyday hydration.`;
  }
  if (kind === "watch") return `${prefix}. Wristwatch with distinctive design and reliable timekeeping for everyday wear.`;
  if (kind === "lego") return `${prefix}. LEGO construction set encouraging creative building and imaginative play.`;
  if (kind === "cap" || kind === "hat") {
    return `${prefix}. Headwear with adjustable fit and durable construction for everyday wear.`;
  }
  if (kind === "socks") return `${prefix}. Socks designed for everyday comfort and durable wear.`;
  if (kind === "trousers") return `${prefix}. Trousers designed for everyday wear with comfortable fit and durable fabric.`;
  if (kind === "underwear") return `${prefix}. Underwear designed for everyday comfort with soft, breathable fabric.`;
  if (kind === "sticker") return `${prefix}. Sticker set for customisation and personal expression.`;
  if (kind === "skateboard") return `${prefix}. Skateboard deck and accessories built for performance and durability.`;
  if (kind === "charger") return `${prefix}. Charging accessory delivering reliable power to compatible devices.`;
  if (kind === "headphone") {
    return `${prefix}. Headphones delivering high-quality audio with comfortable fit for everyday listening.`;
  }
  if (kind === "console") return `${prefix}. Gaming console delivering high-performance gameplay and entertainment.`;
  if (kind === "controller") return `${prefix}. Gaming controller offering precise input and ergonomic comfort.`;
  if (kind === "coin") return `${prefix}. Collectible coin in original mint packaging.`;
  if (kind === "puzzle") return `${prefix}. Puzzle game offering engaging challenges for solo or group play.`;
  if (kind === "light_bulb") {
    const bits = buildLightingDescriptionBits(title);
    return bits
      ? `${prefix}. LED lighting product (${bits}) for residential and commercial use.`
      : `${prefix}. LED lighting / bulb product for residential and commercial use.`;
  }
  if (kind === "home_lamp") {
    return `${prefix}. Lamp / luminaire designed for indoor or outdoor lighting applications.`;
  }
  if (kind === "camping_lamp") {
    return `${prefix}. Portable camping light for outdoor use, battery or mains powered.`;
  }
  if (kind === "flashlight" || kind === "headlamp") {
    return `${prefix}. Portable light designed for hands-free or handheld illumination.`;
  }
  if (kind === "motion_sensor") {
    return `${prefix}. Motion / presence detector for lighting control and building security.`;
  }
  if (kind === "active_component" || kind === "passive_component" || kind === "unknown") {
    return `${prefix}. Electronic product sourced for the Galaxus marketplace assortment.`;
  }
  if (kind === "drinking_glass" || kind === "mug" || kind === "plate" || kind === "bowl") {
    return `${prefix}. Tableware piece for everyday dining and serving.`;
  }
  if (kind === "cutlery" || kind === "cookware" || kind === "kitchen_tool") {
    return `${prefix}. Kitchen product designed for cooking and food preparation.`;
  }
  if (kind === "bedding" || kind === "towel") {
    return `${prefix}. Home textile product for everyday comfort and use.`;
  }
  if (kind === "book") {
    return `${prefix}. Book for reading and reference, in original publisher packaging.`;
  }
  if (kind === "belt" || kind === "gloves" || kind === "scarf" || kind === "dress") {
    return `${prefix}. Fashion accessory or apparel piece designed for everyday wear.`;
  }
  if (kind === "home_accessory") {
    return `${prefix}. Home accessory for everyday living and interior use.`;
  }
  if (CLOTHING_SIZE_KINDS.has(kind)) {
    return `${prefix}. Sports and outdoor apparel designed for comfort and performance.`;
  }
  if (kind === "sunglasses") return `${prefix}. Sunglasses offering eye protection and clear vision outdoors.`;
  if (FOOTWEAR_KINDS.has(kind) && kind !== "sneakers") {
    return `${prefix}. Footwear with durable construction for sport and everyday wear.`;
  }
  return `${prefix}. Lifestyle sneakers with durable construction and all-day comfort.`;
}
