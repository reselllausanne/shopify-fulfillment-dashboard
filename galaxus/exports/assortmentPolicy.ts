import { isWarehouseSupplier } from "@/galaxus/exports/warehouseSupplier";
/**
 * Galaxus assortment policy (requested by Galaxus category management, Oct 2026):
 *
 * - electronics: storage media + IT components only (Galaxus, 2026-10-07): PC component /
 *   storage categories, storage / PC-part keywords, and storage / component brands, from
 *   any supplier. Other electronics (phones, audio, TV, lamps, appliances, drones…) stay.
 *   Kept on purpose (strong sellers): Nvidia, DDR5 RAM, SO-DIMM, Raspberry Pi + accessories.
 * - bulky_shipping: long items that are expensive to ship — fluorescent / LED tubes
 *   ("néon"), and strips / profiles / rails / rods of 1 m or more.
 * - shoe_over_cap: footwear with consumer price > 350 CHF (> 300 CHF for low-retail
 *   running / outdoor / casual brands: a 300+ Hoka / Salomon / On is a thin ask, not
 *   a market price). Scope defaults to Tali's focus brands (stxBrandBuckets) with no
 *   collab exemption; env switches to all brands (GALAXUS_SHOE_CAP_SCOPE=all) or
 *   re-enables the collab exemption (GALAXUS_SHOE_CAP_COLLAB_EXEMPT=1).
 * - size_price_outlier: STX size priced ≥ 1.5× the median of the product's in-feed
 *   sizes (one Salomon size at 350 while the rest sit at 150 → SAV). Needs the
 *   feed-wide index from buildStxSizePriceMedianIndex. GALAXUS_STX_SIZE_OUTLIER_RATIO=0 disables.
 * - rei_not_allowlisted: REI rows outside reiGalaxusAllowlist (GALAXUS_REI_ALLOWLIST=0 disables).
 * - plush (Galaxus / Tali, 2026-10-27): soft toys / stuffed animals (Jellycat, "Plush"
 *   titles). Always blocked — fashion-only alone was not enough (STX defaulted them to
 *   sneakers). Hard art toys (Bearbrick) stay allowed.
 * - lego: relisted 2026-11-24 (was temp delist 2026-11-09). "lego" is in FASHION_EXEMPT_KINDS;
 *   LEGO uses a 1000 CHF price cap instead of 300. Re-delist: add `if (kind === "lego") return "lego"` after plush.
 * - hobby_toy (2026-11-09, console 2026-11-16): Pokémon/TCG, board/card/figurine games, dice,
 *   dolls, fidget, squishy, advent calendars, books, keyholders, bike baskets, vinyl, helmets,
 *   PS5/console covers, gaming controllers, consoles (PS5/Xbox/Switch), ASUS gaming
 *   peripherals, pocket knives (Taschenmesser). Title + kind hard block (STX often classifies
 *   these as sneakers → Mode keep). Fashion collabs (Pokémon sneakers, Nike Pocket Knife DM) stay.
 * - product_type_block (2026-11-10): Galaxus Product types from
 *   "Product type to remove - SM.xlsx" (132 German leaves). Match supplierProductType +
 *   category-path segments (+ synonyms). Wins over fashion-kept kinds (e.g. Smartwatch).
 * - non_fashion (Galaxus, 2026-10-13): only "Mode > …" categories + the sport / bag types on
 *   Galaxus's fashion list. Exempt: REI allowlist only (LEGO/WEL/TCG/console paused).
 *   GALAXUS_FASHION_ONLY=0 disables.
 * - price_outlier: consumer price above GALAXUS_MAX_RETAIL_CHF (default 300, every supplier).
 *   REI allowlist exempt (curated prior sales — Jetson / GB10 / etc. sit above the fashion cap).
 *   LEGO sets use a 1000 CHF cap since 2026-11-24 (GALAXUS_LEGO_MAX_RETAIL_CHF) (was closed 2026-10-26 after the Klimt weekend trial).
 *   GALAXUS_PRICE_OUTLIER_FILTER=1 also blocks STX asks far above brand retail.
 * - Unknown kind (2026-11-11): the classifier no longer falls back to Sneakers for non-footwear
 *   suppliers (HAW toys/condoms, ALT appliances, VEN batteries, EXL toys…); kind "unknown" is
 *   only kept for FASHION_UNKNOWN_KIND_SUPPLIERS, everything else is non_fashion.
 * - Per-SKU fashion / supplier-disabled holes: galaxusAssortmentExceptions.ts (Tali mail dump).
 *
 * Master + offer skip blocked rows; stock feed pushes QuantityOnStock=0 to delist.
 * Kill switch: GALAXUS_ASSORTMENT_POLICY=0.
 */
import { classifyGalaxusProductKind, isFootwearKind, nerGearPath } from "@/galaxus/exports/productClassification";
import { galaxusCategoryPathForKind, type GalaxusProductKind } from "@/galaxus/exports/galaxusCategoryPaths";
import { classifyStxBrand, normalizeStxBrand } from "@/galaxus/exports/stxBrandBuckets";
import { bwzShipChfFromManualNote, isBwzUnshippableNote } from "@/app/lib/bwzParcel";
import { isGalaxusReiAllowlistEnabled, isReiGalaxusAllowlisted } from "@/galaxus/exports/reiGalaxusAllowlist";
import { galaxusCategoryBlocklistCategory, isGalaxusManuallyBlocked } from "@/galaxus/exports/galaxusManualBlocklist";
import { matchesGalaxusProductTypeBlocklist } from "@/galaxus/exports/galaxusProductTypeBlocklist";
import { feedSizeOf } from "@/galaxus/exports/nerShoeSize";
import { isGalaxusNerApparelOnlyEnabled, isNerApparelOrShoe, isNerWornByKind } from "@/galaxus/exports/nerApparelOnly";
import {
  galaxusCategoryBlockExemptProviderKeys,
  galaxusDisabledSupplierExemptProviderKeys,
  galaxusFashionExemptProviderKeys,
  galaxusHobbyToyExemptProviderKeys,
  galaxusPriceCapExemptProviderKeys,
} from "@/galaxus/exports/galaxusAssortmentExceptions";

export type GalaxusAssortmentBlockReason =
  | "electronics"
  | "shoe_over_cap"
  | "size_price_outlier"
  | "price_outlier"
  | "bulky_shipping"
  | "gift_card"
  | "rei_not_allowlisted"
  | "plush"
  | "lego"
  | "hobby_toy"
  | "non_fashion"
  | "manual_block"
  | "food"
  | "category_block"
  | "product_type_block"
  | "supplier_disabled"
  | "ner_not_apparel";

export type GalaxusAssortmentInput = {
  providerKey?: string | null;
  supplierVariantId?: string | null;
  supplierKey?: string | null;
  gtin?: string | null;
  title?: string | null;
  brand?: string | null;
  sizeRaw?: string | null;
  supplierProductType?: string | null;
  /** Galaxus SuggestedRetailPriceInclVat_CHF when we send one (STX). */
  suggestedRetailInclVatChf?: number | null;
  /** Feed purchase price ex VAT (CHF). Used to estimate consumer price when no SRP. */
  purchasePriceExVatChf?: number | null;
  /** Brand retail price (KickDB, USD). */
  brandRetailPrice?: number | null;
  /** SupplierVariant.manualNote — BWZ stores parcel class / ship CHF here. */
  manualNote?: string | null;
  /** Median consumer price of the product's in-feed STX sizes (buildStxSizePriceMedianIndex). */
  productSizeMedianChf?: number | null;
};

const PRICE_OUTLIER_SUPPLIER_KEYS = new Set(["stx"]);

const IT_COMPONENT_PATH_RE =
  /^IT \+ Multimedia > (?:PC Komponenten|Peripherie > Speicher|Netzwerk > Netzwerkspeicher)\b/;

/** Regex classifier mislabels bike / sport gear here (RockShox "Charger", "Massi IOS"). */
const CLASSIFIER_ELECTRONICS_SKIP_SUPPLIERS = new Set(["ner"]);

/** Storage media + PC components by title, for suppliers whose classifier does not know them. */
const IT_COMPONENT_TEXT_RE = new RegExp(
  [
    "\\bssd\\b",
    "\\bhdd\\b",
    "\\bnvme\\b",
    "\\bm\\.2\\b",
    "festplatte",
    "disque dur",
    "hard drive",
    "usb[- ]?stick",
    "cl[eé] usb",
    "speicherkarte",
    "memory card",
    "carte m[eé]moire",
    "micro ?sd(?:hc|xc)?\\b",
    "\\bsd(?:hc|xc)\\b",
    "compactflash",
    "\\bddr[2-5]\\b",
    "so-?dimm",
    "arbeitsspeicher",
    "grafikkarte",
    "graphics card",
    "carte graphique",
    "geforce",
    "radeon",
    "\\brtx ?\\d{4}\\b",
    "\\bgtx ?\\d{3,4}\\b",
    "prozessor",
    "processeur",
    "\\bcpu\\b",
    "ryzen",
    "core i[3579]\\b",
    "mainboard",
    "motherboard",
    "carte m[eè]re",
    "netzteil",
    "\\bpsu\\b",
    "pc[- ]?geh[aä]use",
    "festplattengeh[aä]use",
    "cpu[- ]?k[uü]hler",
    "wasserk[uü]hlung",
  ].join("|"),
  "i"
);
const IT_COMPONENT_CASE_RE = /\b\d+\s?GB\b[^,]*\bRAM\b|\bRAM\b[^,]*\b\d+\s?GB\b|\bNAS\b/;

const IT_COMPONENT_KEEP_RE = /raspberry|\brpi\b|nvidia|\bddr5\b|so-?dimm|\bcsx\b/i;

const TUBE_LAMP_RE =
  /\btube led\b|\bled[- ]?tube\b|led[- ]?r[oö]hre|leuchtstoff(?:r[oö]hre|lampe)|\btube fluo|\bn[eé]on (?:tube|lamp|lampe|r[oö]hre)\b|\btube n[eé]on\b|\bT[58]\b[^,]*\b(?:led|tube|r[oö]hre)\b/i;
const LONG_ITEM_RE =
  /\b(?:strip|ruban|lichtband|rail|tige|barre|baguette)\b|profil|schiene|streifen|stange|rohr|(?<!steckdosen)leiste/i;
const LENGTH_1M_PLUS_RE = /(?<![\d.,])(?:[1-9]\d?(?:[.,]\d+)?\s?m|[1-9]\d{3,}\s?mm)\b/i;

/** Sport-tree product types on Galaxus's fashion list (Solutions Manzinali.xlsx) + bags. */
const FASHION_EXTRA_LEAVES = new Set([
  "Laufschuhe",
  "Wanderschuhe",
  "Outdoorjacken",
  "Outdoorhose",
  "Sportshirt",
  "Funktionsshirt",
  "Funktionsunterhose",
  "Gamaschen",
  "Sportsocken",
  "Velojacke",
  "Velotrikot",
  "Sport-BH",
  "Velohosen",
  "Sturmhaube + Halsschlauch",
  "Armlinge + Beinlinge",
  "Schweissband",
  "Rucksack",
  "Tasche",
  "Bauchtasche",
]);
/** Non-fashion kind keep holes — empty after console delist 2026-11-16.
 *  LEGO / tradingcard / controller paused 2026-11-09; console 2026-11-16. */
const FASHION_EXEMPT_KINDS = new Set<GalaxusProductKind>(["lego"]);
/** Non-fashion keep holes — ledger in galaxusAssortmentExceptions.ts. */
const FASHION_EXEMPT_PROVIDER_KEYS = galaxusFashionExemptProviderKeys();
/** REI allowlist path only (Jetson). WEL paused 2026-11-09 — whole supplier disabled. */
const FASHION_EXEMPT_SUPPLIERS = new Set(["rei"]);
/** Hobby / toy kinds always delisted (independent of fashion-only). */
const HOBBY_TOY_BLOCKED_KINDS = new Set<GalaxusProductKind>([
  "tradingcard",
  // Was tradingcard via StockX "collectibles" alias; keep blocked (no new listings from re-categorising).
  "collectible_figure",
  "controller",
  "console",
  "boardgame",
  "cardgame",
  "rpg",
  "miniature",
  "dice",
  "playmat",
  "game_accessory",
  "puzzle",
  "book",
  "coin",
]);
/** BWZ / REI / WEL delist holes — same ledger. */
const DISABLED_SUPPLIER_EXEMPT_PROVIDER_KEYS = galaxusDisabledSupplierExemptProviderKeys();
/** Category cleanup blocklist holes — same ledger. */
const CATEGORY_BLOCK_EXEMPT_PROVIDER_KEYS = galaxusCategoryBlockExemptProviderKeys();
/** Hobby / toy (e.g. console) holes — same ledger. */
const HOBBY_TOY_EXEMPT_PROVIDER_KEYS = galaxusHobbyToyExemptProviderKeys();
/** Absolute 300 CHF price-cap holes — same ledger. */
const PRICE_CAP_EXEMPT_PROVIDER_KEYS = galaxusPriceCapExemptProviderKeys();
const FASHION_UNKNOWN_KIND_SUPPLIERS = new Set(["stx", "gld", "whs"]);
const APPAREL_SIZE_RE = /^(?:[2-5]?X{0,3}[SL]|XS|M|\d{2,3}(?:\/\d{2,3})?\s*cm)$/i;
const APPAREL_TEXT_RE =
  /\b(t-?shirts?|tees?|shirts?|hoodies?|sweat\w*|pullover|crewneck|beanies?|m[uü]tze|caps?|hats?|slides?|jackets?|jacke|hosen?|cordhose|pants|shorts|jeans|socks?|socken|leggings?|tights|dress|kleid|body|strampler)\b/i;

const GIFT_CARD_RE = /gutschein|geschenkkarte|gift ?card|carte[- ]cadeau|bon[- ]cadeau|e-?voucher/i;

/** Sports nutrition / freeze-dried meals (mostly NER, French titles). */
const FOOD_TEXT_RE =
  /[ée]nerg[ée]tiques?|\b(?:gels?|poudres?|pastilles|comprim[ée]s|g[ée]lules|tablettes?)\s+(?:de r[ée]cup|r[ée]cup|isotoniques?|hypotoniques?|prot[ée]in|d'effort|d'hydratation|hydratante?s?|[ée]lectrolytes?|de sel|sal[ée]e?s?|sportive)|\bboissons?\b|[ée]lectrolytes?\b|\bprot[ée]ines?\b|\bwhey\b|isotonique|maltr?odextrine|\bbcaa\b|cr[ée]atine|p[aâ]tes? de fruits?|lyophilis[ée]|d[ée]shydrat[ée]|multivitamin|spiruline|barres? (?:c[ée]r[ée]ales|prot|[ée]nerg)|compotes?|caf[ée]ine|\bchews\b|shot bloks|bonbons/i;
const FOOD_NOT_RE =
  /\b(bidons?|flasques?|gourdes?|ceintures?|porte-?dossard|chaussures?|sacs?|gilets?|shorts?|sweats?|t-?shirts?|maillots?|vestes?|casquettes?|harnais|gants?|selles?|ruban|hoodies?|jerseys?|socks?|caps?|beanies?|headbands?|warmers?|slides|windbreakers?|jackets?|sweatshirts?|bags?|backpacks?)\b/i;
const FOOD_BRANDS = new Set([
  "226ers", "decathlon nutrition", "overstims", "powerbar", "tā energy", "ta energy", "goldnutrition", "meltonic",
  "baouw", "santa madre", "näak", "naak", "apurna", "nduranz", "chimpanzee", "isostar", "styrkr",
  "precision fuel & hydration", "andros sport", "maurten", "gu", "clif bar", "pillar", "hydratis", "hydrascore",
  "neversecond", "high5", "science in sport", "sis", "enervit", "tailwind", "nutrixxion", "sponser", "winforce",
  "squeezy", "mulebar", "voyager", "firepot", "mx3",
]);

function isFoodItem(input: GalaxusAssortmentInput, supplierKey: string): boolean {
  const title = String(input.title ?? "");
  if (FOOD_NOT_RE.test(title)) return false;
  if (FOOD_TEXT_RE.test(title)) return true;
  // Brand match NER-only: StockX "GU" is the Uniqlo apparel label.
  return supplierKey === "ner" && FOOD_BRANDS.has(String(input.brand ?? "").trim().toLowerCase());
}

/** Soft toys — belt-and-braces when classifier kind is not yet plush (stale path / alias). */
const PLUSH_SOFT_TOY_RE =
  /\b(plushieverse|plush(?:ie)?s?|soft ?toys?|stuffed (?:animal|toy)|kuscheltiere?|stofftiere?|peluches?|doudous?)\b/i;

/** Toys Tali pulled. Title match so a new GTIN is blocked without a key list. Apparel collabs stay. Bearbrick stays. */
const OFFSHEET_COLLECTIBLE_RE = /\b(funko|labubu|pop\s?mart|hot\s?wheels)\b/i;
const OFFSHEET_SPONGEBOB_RE = /\bsponge\s?bob\b/i;
const OFFSHEET_TOY_RE = /\b(figures?|vinyl|plushieverse|plush(?:ie)?s?|blind\s?box|youtooz|kidrobot|dissectibles?)\b/i;

function isOffSheetCollectible(input: GalaxusAssortmentInput): boolean {
  const text = `${input.title ?? ""} ${input.brand ?? ""}`;
  if (OFFSHEET_COLLECTIBLE_RE.test(text)) {
    return !(APPAREL_TEXT_RE.test(text) || FOOTWEAR_TEXT_RE.test(text) || BAG_NOUN_RE.test(text));
  }
  return OFFSHEET_SPONGEBOB_RE.test(text) && OFFSHEET_TOY_RE.test(text);
}
const PLUSH_SOFT_TOY_BRANDS = new Set(["jellycat"]);

/** Bags, wallets and purses: a plush-shaped backpack is still a bag, not a toy. */
const BAG_NOUN_RE = /\b(backpacks?|rucksacks?|bags?|crossbody|wallets?|purses?|coin purse|tote)\b/i;

/** Licensed merch that is a garment, accessory or bag, not a toy (Pokémon wallet, Barbie pyjama, "Dice" sunglasses). */
const MERCH_KEEP_RE =
  /\b(sunglasses|glasses|pyjamas?|pajamas?|poncho|neck warmers?|tour de cou|neoprene|suit|balaclavas?|mittens?|clogs?|slippers?|wallets?|purses?|waist bags?|crossbody)\b/i;
function isLicensedMerchNotToy(input: GalaxusAssortmentInput): boolean {
  const text = `${input.title ?? ""} ${input.supplierProductType ?? ""}`;
  return hasFashionEvidence(input) || BAG_NOUN_RE.test(text) || FOOTWEAR_TEXT_RE.test(text) || MERCH_KEEP_RE.test(text);
}

/** Explicit toy words. NER has no toy catalog: for NER a bare "Plush" is a fabric. */
const PLUSH_EXPLICIT_TOY_RE = /\b(soft ?toys?|stuffed (?:animal|toy)|kuscheltiere?|stofftiere?|peluches?|doudous?|plushieverse)\b/i;

function isPlushSoftToy(input: GalaxusAssortmentInput): boolean {
  if (PLUSH_SOFT_TOY_BRANDS.has(normalizeStxBrand(input.brand))) return true;
  const text = `${input.title ?? ""} ${input.supplierProductType ?? ""}`;
  if (!PLUSH_SOFT_TOY_RE.test(text)) return false;
  // "Plush" is also a fabric ("Plush Pile jacket", "Plush beanie", "Plush flip flops") and a bag shape.
  return !isLicensedMerchNotToy(input);
}

/** Title / type patterns for hobby toys misclassified as sneakers (Mode keep hole). */
const HOBBY_TOY_TITLE_RE =
  /\b(fidget|squishy|squishmallows?|barbie|american\s*girl|advent(?:s)?[- ]?calendars?|adventskalender|calendrier de l['’]?avent|key[- ]?holders?|schlüsselanhänger|porte[- ]clés|porte[- ]cles|bike\s*baskets?|bicycle\s*baskets?|fahrradkörbe?|fahrradkorb|lenkerkorb|panier\s*(?:vélo|velo)|ps5\s*covers?|playstation\s*5\s*covers?|console\s*covers?|dualsense\s*covers?|controller\s*(?:covers?|skins?|cases?)|schallplatten?|vinyl\s*records?|\bvinyles?\b|board\s*games?|brettspiele?|gesellschaftsspiele?|card\s*games?|kartenspiele?|warhammer|tabletop|miniature\s*games?|figurines?\s*games?|dungeons?\s*&\s*dragons|elite\s*trainer|booster\s*(?:box|pack)|trading\s*cards?|\btcg\b|\bwürfel\b|\bdice\b|playmats?|sammelkarten?|\bbooks?\b|\bbücher\b|\bbuch\b|\blivres?\b|pocket\s*knifes?|pocketknives?|taschenmesser|couteaux?\s*de\s*poche|swiss\s*army\s*knifes?)\b/i;
const HOBBY_DOLL_RE = /\b(dolls?|barbie|american\s*girl|poupees?|poupées?|puppen?)\b/i;
const HOBBY_HELMET_RE =
  /\b(helmets?|skihelme?|fahrradhelme?|bike\s*helmets?|cycling\s*helmets?|snowboard\s*helmets?|casques?\s*(?:vélo|velo|ski|intégral|integral))\b/i;
const HOBBY_BLOCKED_BRANDS = new Set(["asus"]);

function isHobbyToyBlocked(input: GalaxusAssortmentInput, kind: GalaxusProductKind): boolean {
  const text0 = `${input.title ?? ""} ${input.brand ?? ""} ${input.supplierProductType ?? ""}`;
  const hardTcg = /\b(booster\s*(?:box|pack)|elite\s*trainer|trading\s*cards?|\btcg\b|sammelkarten?)\b/i.test(text0);
  if (HOBBY_TOY_BLOCKED_KINDS.has(kind) && (hardTcg || !isLicensedMerchNotToy(input))) return true;
  if (HOBBY_BLOCKED_BRANDS.has(normalizeStxBrand(input.brand))) return true;
  const text = `${input.title ?? ""} ${input.brand ?? ""} ${input.supplierProductType ?? ""}`;
  // "Under helmet cap", "Helmet hoodie": garments named after the helmet they go with.
  if (HOBBY_HELMET_RE.test(text) && !(isLicensedMerchNotToy(input) || APPAREL_TEXT_RE.test(text))) return true;
  // "Doll" colorways on sneakers stay; real dolls go.
  if (HOBBY_DOLL_RE.test(text) && !isLicensedMerchNotToy(input)) return true;
  if (!HOBBY_TOY_TITLE_RE.test(text)) return false;
  // TCG tokens always block even on a fashion title.
  if (/\b(booster\s*(?:box|pack)|elite\s*trainer|trading\s*cards?|\btcg\b|sammelkarten?)\b/i.test(text)) {
    return true;
  }
  // Fashion collabs (e.g. apparel mentioning "vinyl") stay; licensed bags (Barbie / Squishmallows backpack) too.
  if (hasFashionEvidence(input) || APPAREL_TEXT_RE.test(text) || FOOTWEAR_TEXT_RE.test(text) || isLicensedMerchNotToy(input)) return false;
  return true;
}

const IT_COMPONENT_BRANDS = new Set([
  "sandisk",
  "kingston",
  "crucial",
  "western digital",
  "wd",
  "seagate",
  "lexar",
  "transcend",
  "synology",
  "qnap",
  "intel",
  "amd",
  "asrock",
  "be quiet!",
  "noctua",
  "g.skill",
  "adata",
  "pny",
  "verbatim",
]);

/** "Pool slides" / water shoes are footwear; the SM "pool" product-type block is for pool gear. */
const POOL_FOOTWEAR_RE = /\b(slides?|flip[- ]?flops?|sandals?|clogs?|water shoes?|pool shoes?)\b/i;

const FOOTWEAR_TEXT_RE =
  /\b(sneakers?|shoes?|chaussures?|schuhe?|trainers?|boots?|sandals?|sandales?|slippers?|clogs?|flip[- ]?flops?|dunk|jordan|yeezy|air ?max|air ?force|af1|cortez|vomero|pegasus|p-6000|samba|gazelle|superstar|asics|gel-\w+|new ?balance|salomon|xt-6|hoka|on running|birkenstock|ugg|crocs|converse|chuck taylor|timberland|foamposite|kobe|lebron)\b/i;

const FOCUS_SHOE_BRAND_TITLE_RE =
  /\b(nike|jordan|asics|new balance|hoka|salomon|saucony|puma|ugg|brooks|converse|mizuno|birkenstock|crocs|autry|on running)\b/i;

/** Brands whose retail rarely exceeds ~200 CHF: keep the lower shoe cap. */
const LOW_CAP_SHOE_BRANDS = new Set([
  "hoka",
  "hoka one one",
  "salomon",
  "on",
  "on running",
  "asics",
  "saucony",
  "brooks",
  "mizuno",
  "puma",
  "converse",
  "crocs",
  "ugg",
  "birkenstock",
]);
const LOW_CAP_SHOE_TITLE_RE =
  /\b(hoka|salomon|on running|asics|saucony|brooks|mizuno|puma|converse|crocs|ugg|birkenstock)\b/i;

const SHOE_SIZE_RE = /^(?:(?:EU|US|UK)\s*)?(?:[MWYC]\s*)?\d{1,2}(?:[.,]\d)?(?:\s*[12]\/3)?\s*[CYW]?$/i;

/** Collabs / hype lines allowed above the shoe cap. Lowercase match on title + brand. */
const SHOE_COLLAB_RE = new RegExp(
  [
    "off[- ]?white",
    "travis scott",
    "cactus jack",
    "fragment",
    "sacai",
    "union",
    "a ma mani[eè]re",
    "st[uü]ssy",
    "supreme",
    "kaws",
    "wotherspoon",
    "comme des gar[cç]ons",
    "\\bcdg\\b",
    "j ?balvin",
    "bad bunny",
    "fear of god",
    "ambush",
    "patta",
    "parra",
    "concepts",
    "kith",
    "undefeated",
    "atmos",
    "\\bclot\\b",
    "social status",
    "salehe",
    "aim[eé] leon dore",
    "jjjjound",
    "dior",
    "louis vuitton",
    "tom sachs",
    "bodega",
    "palace",
    "\\bbape\\b",
    "a bathing ape",
    "levi'?s",
    "nigo",
    "sb dunk",
    "dunk low sb",
    "friends and family",
    "\\bstrangelove\\b",
    "ben ?& ?jerry",
    "chunky dunky",
    "playstation",
    "eminem",
    "drake",
    "nocta",
    "trophy room",
    "eric emanuel",
    "doernbecher",
    "\\bpe\\b",
    "sample",
    "jacquemus",
    "wales bonner",
    "grace wales",
    "pharrell",
    "humanrace",
    "jerry lorenzo",
    "maison margiela",
    "\\bmm6\\b",
    "rick owens",
    "balenciaga",
  ].join("|"),
  "i"
);

function readNumberEnv(name: string, fallback: number): number {
  const n = Number.parseFloat(String(process.env[name] ?? ""));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function isGalaxusAssortmentPolicyEnabled(): boolean {
  const raw = String(process.env.GALAXUS_ASSORTMENT_POLICY ?? "1").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

/** Footwear consumer price cap (CHF incl VAT). Env: GALAXUS_SHOE_MAX_RETAIL_CHF. */
export function galaxusShoeMaxRetailChf(): number {
  return readNumberEnv("GALAXUS_SHOE_MAX_RETAIL_CHF", 350);
}

/** Cap for low-retail brands (LOW_CAP_SHOE_BRANDS). Env: GALAXUS_SHOE_LOW_CAP_MAX_RETAIL_CHF. */
export function galaxusShoeLowCapMaxRetailChf(): number {
  return readNumberEnv("GALAXUS_SHOE_LOW_CAP_MAX_RETAIL_CHF", 300);
}

/** Brand field wins; title only when brand is empty (NER) so "Nike x Converse" stays Nike. */
export function isLowCapShoeBrand(input: { title?: string | null; brand?: string | null }): boolean {
  const brand = normalizeStxBrand(input.brand);
  if (brand) return LOW_CAP_SHOE_BRANDS.has(brand);
  return LOW_CAP_SHOE_TITLE_RE.test(String(input.title ?? ""));
}

export function galaxusShoeMaxRetailChfFor(input: { title?: string | null; brand?: string | null }): number {
  return isLowCapShoeBrand(input)
    ? Math.min(galaxusShoeLowCapMaxRetailChf(), galaxusShoeMaxRetailChf())
    : galaxusShoeMaxRetailChf();
}

/** Size / product-median ratio that blocks an STX size. 0 disables. Env: GALAXUS_STX_SIZE_OUTLIER_RATIO. */
export function galaxusStxSizeOutlierRatio(): number {
  const n = Number.parseFloat(String(process.env.GALAXUS_STX_SIZE_OUTLIER_RATIO ?? "1.5"));
  return Number.isFinite(n) && n >= 0 ? n : 1.5;
}

/** Fewer in-feed sizes than this → median is not a reliable reference. */
const SIZE_OUTLIER_MIN_SIZES = 3;

function stxSizeProductKey(candidate: any): string | null {
  const variant = candidate?.variant ?? {};
  const supplierKey = resolveAssortmentSupplierKey({
    supplierKey: candidate?.mapping?.supplierKey ?? null,
    supplierVariantId: variant?.supplierVariantId ?? null,
    providerKey: candidate?.providerKey ?? null,
  });
  if (supplierKey !== "stx") return null;
  const sku = String(variant?.supplierSku ?? "").trim().toLowerCase();
  return sku ? sku : null;
}

function candidateSrp(candidate: any): number | null {
  const n = Number(candidate?.variant?.suggestedRetailPriceInclVat);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Median SRP per STX product (supplierSku = product-level SKU) over in-stock feed candidates.
 * Products with fewer than SIZE_OUTLIER_MIN_SIZES priced sizes are left out.
 */
export function buildStxSizePriceMedianIndex(candidates: readonly any[]): Map<string, number> {
  const pricesByProduct = new Map<string, number[]>();
  for (const candidate of candidates) {
    const key = stxSizeProductKey(candidate);
    const srp = candidateSrp(candidate);
    if (!key || srp == null) continue;
    if (!(Number(candidate?.variant?.stock ?? 0) > 0)) continue;
    const list = pricesByProduct.get(key) ?? [];
    list.push(srp);
    pricesByProduct.set(key, list);
  }
  const index = new Map<string, number>();
  for (const [key, prices] of pricesByProduct) {
    if (prices.length < SIZE_OUTLIER_MIN_SIZES) continue;
    prices.sort((a, b) => a - b);
    const mid = Math.floor(prices.length / 2);
    index.set(key, prices.length % 2 === 0 ? (prices[mid - 1]! + prices[mid]!) / 2 : prices[mid]!);
  }
  return index;
}

export function isGalaxusPriceOutlierFilterEnabled(): boolean {
  const raw = String(process.env.GALAXUS_PRICE_OUTLIER_FILTER ?? "0").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

/**
 * BWZ rows without a parcel class are priced with CHF 2 ship; above this feed price
 * (ex VAT) they are likely big / heavy, so block. Env: GALAXUS_BWZ_UNKNOWN_PARCEL_MAX_CHF.
 */
export function galaxusBwzUnknownParcelMaxChf(): number {
  return readNumberEnv("GALAXUS_BWZ_UNKNOWN_PARCEL_MAX_CHF", 100);
}

/** Absolute consumer price cap for any item (CHF incl VAT). Env: GALAXUS_MAX_RETAIL_CHF. */
export function galaxusMaxRetailChf(): number {
  return readNumberEnv("GALAXUS_MAX_RETAIL_CHF", 300);
}

/** Max consumer price / brand retail multiple. Env: GALAXUS_MAX_RETAIL_MULTIPLE. */
export function galaxusMaxRetailMultiple(): number {
  return readNumberEnv("GALAXUS_MAX_RETAIL_MULTIPLE", 20);
}

/** Galaxus consumer price ≈ purchase ex VAT × this (median SRP / net price on sold lines). */
export function galaxusEstimatedRetailMarkup(): number {
  return readNumberEnv("GALAXUS_ESTIMATED_RETAIL_MARKUP", 1.4);
}

/** Swiss VAT rate used to turn a sell price ex VAT into the consumer price. Env: GALAXUS_SWISS_VAT_RATE. */
export function galaxusSwissVatRate(): number {
  return readNumberEnv("GALAXUS_SWISS_VAT_RATE", 0.081);
}

export function resolveAssortmentSupplierKey(input: GalaxusAssortmentInput): string {
  const explicit = String(input.supplierKey ?? "").trim().toLowerCase();
  if (explicit) return explicit;
  const sv = String(input.supplierVariantId ?? "").trim().toLowerCase();
  const fromSv = sv.split(/[_:]/)[0];
  if (fromSv) return fromSv;
  return String(input.providerKey ?? "").trim().split("_")[0].toLowerCase();
}

export function estimateGalaxusConsumerPriceChf(input: GalaxusAssortmentInput): number | null {
  // The 300 CHF cap is the price we sell at, including VAT. Suggested retail is not that
  // price: StockX SRP can sit above a sell price we would still list.
  // On the feed, purchasePriceExVatChf is the Galaxus sell ex VAT already.
  const sellExVat = Number(input.purchasePriceExVatChf);
  if (Number.isFinite(sellExVat) && sellExVat > 0) {
    return sellExVat * (1 + galaxusSwissVatRate());
  }
  const srp = Number(input.suggestedRetailInclVatChf);
  if (Number.isFinite(srp) && srp > 0) return srp;
  return null;
}

export function isShoeCollab(input: { title?: string | null; brand?: string | null }): boolean {
  return SHOE_COLLAB_RE.test(`${input.title ?? ""} ${input.brand ?? ""}`);
}

function hasFootwearEvidence(input: GalaxusAssortmentInput): boolean {
  if (SHOE_SIZE_RE.test(String(input.sizeRaw ?? "").trim())) return true;
  return FOOTWEAR_TEXT_RE.test(`${input.title ?? ""} ${input.brand ?? ""}`);
}

export function isItComponent(input: { title?: string | null; brand?: string | null }): boolean {
  if (IT_COMPONENT_KEEP_RE.test(`${input.title ?? ""} ${input.brand ?? ""}`)) return false;
  if (IT_COMPONENT_BRANDS.has(normalizeStxBrand(input.brand))) return true;
  const title = String(input.title ?? "");
  return IT_COMPONENT_TEXT_RE.test(title) || IT_COMPONENT_CASE_RE.test(title);
}

export function isBulkyShippingItem(input: { title?: string | null }): boolean {
  const title = String(input.title ?? "");
  if (TUBE_LAMP_RE.test(title)) return true;
  return LONG_ITEM_RE.test(title) && LENGTH_1M_PLUS_RE.test(title);
}

function isBwzShippingUnsafe(input: GalaxusAssortmentInput): boolean {
  if (isBwzUnshippableNote(input.manualNote)) return true;
  if (bwzShipChfFromManualNote(input.manualNote) != null) return false;
  const price = Number(input.purchasePriceExVatChf);
  return Number.isFinite(price) && price > galaxusBwzUnknownParcelMaxChf();
}

/** Focus brand by brand field, or by footwear-brand name in the title (NER titles often lack brand). */
export function isFocusShoeBrand(input: { title?: string | null; brand?: string | null }): boolean {
  if (classifyStxBrand(input.brand) === "FOCUS") return true;
  return FOCUS_SHOE_BRAND_TITLE_RE.test(String(input.title ?? ""));
}

export function galaxusShoeCapScope(): "focus" | "all" {
  return String(process.env.GALAXUS_SHOE_CAP_SCOPE ?? "focus").trim().toLowerCase() === "all" ? "all" : "focus";
}

export function isGalaxusShoeCapCollabExempt(): boolean {
  const raw = String(process.env.GALAXUS_SHOE_CAP_COLLAB_EXEMPT ?? "0").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

function isShoeCapInScope(input: GalaxusAssortmentInput): boolean {
  if (galaxusShoeCapScope() === "focus" && !isFocusShoeBrand(input)) return false;
  if (isGalaxusShoeCapCollabExempt() && isShoeCollab(input)) return false;
  return true;
}

/** Suppliers fully delisted from Galaxus. GALAXUS_DISABLED_SUPPLIERS overrides (comma list, "" = none). */
export function galaxusDisabledSuppliers(): Set<string> {
  const raw = process.env.GALAXUS_DISABLED_SUPPLIERS;
  // rei: whole catalog off (2026-11-02). Jetson Orin Nano stays via assortment exception.
  // wel: WellPlayed whole catalog off (2026-11-09).
  // exl: Ex Libris whole catalog off (2026-11-11) — also skipped in scrape cron + master/specs builders.
  // alt haw ven wrk fan bae (2026-11-11): removed with bwz/exl from ALL feeds incl. master/specs
  // (see hardRemovedSuppliers.ts) — wrong categories reported by Galaxus, unused until next year.
  const list = raw === undefined ? "bwz,rei,wel,exl,alt,haw,ven,wrk,fan,bae" : raw;
  return new Set(
    list
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isGalaxusFashionOnlyEnabled(): boolean {
  const raw = String(process.env.GALAXUS_FASHION_ONLY ?? "1").trim().toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

/** Shoe / apparel size or clothing word overrides keyword misclassification ("Pool Slide" → pool_robot). */
function hasFashionEvidence(input: GalaxusAssortmentInput): boolean {
  const size = String(input.sizeRaw ?? "").trim();
  if (SHOE_SIZE_RE.test(size) || APPAREL_SIZE_RE.test(size)) return true;
  const text = `${input.title ?? ""} ${input.brand ?? ""}`;
  return APPAREL_TEXT_RE.test(text) || FOOTWEAR_TEXT_RE.test(text);
}

export function isGalaxusFashionKept(
  kind: GalaxusProductKind,
  supplierKey: string,
  input: GalaxusAssortmentInput = {}
): boolean {
  if (FASHION_EXEMPT_SUPPLIERS.has(supplierKey)) return true;
  if (FASHION_EXEMPT_KINDS.has(kind)) return true;
  if (FASHION_EXEMPT_PROVIDER_KEYS.has(String(input.providerKey ?? "").trim().toUpperCase())) return true;
  // Companys and Tally Weijl name their category themselves: without one, « unknown » would go out as sneakers.
  if (kind === "unknown" && (supplierKey === "cpy" || supplierKey === "tly")) return false;
  if (supplierKey === "ner") {
    // "unknown" is glasses, a wetsuit, ski goggles… under their real category (nerGearCategories.ts). What Galaxus asked to
    // remove is already out (product types, ner_not_apparel): the rest was on sale as "Sneakers" and stays on sale.
    if (kind === "unknown") return nerGearPath({ title: input.title, brand: input.brand, sizeRaw: input.sizeRaw, supplierKey }) !== null;
    if (isFootwearKind(kind)) return true; // "40¾": a shoe size our patterns do not read
  }
  if (hasFashionEvidence(input)) return true;
  // Unclassified falls back to the Sneakers path — only trustworthy for sneaker suppliers.
  if (kind === "unknown") return FASHION_UNKNOWN_KIND_SUPPLIERS.has(supplierKey);
  const path = galaxusCategoryPathForKind(kind, supplierKey);
  if (path.startsWith("Mode >")) return true;
  return FASHION_EXTRA_LEAVES.has(path.split(">").pop()!.trim());
}

/**
 * The reasons that only express what we chose (or Galaxus asked, 2026-10-13: « fashion only ») to list from DROPSHIP
 * catalogues. With WAREHOUSE_GALAXUS_ALL_GOODS=1 they no longer hide a pair on our own shelf (Pokémon, gear, anything
 * the warehouse sells). Still applied to our shelf: manual blocks, category blocks, food and gift cards.
 */
const WAREHOUSE_ALL_GOODS_LIFTS: ReadonlySet<GalaxusAssortmentBlockReason> = new Set([
  "non_fashion",
  "hobby_toy",
  "plush",
  "lego",
  "electronics",
  "bulky_shipping",
  "product_type_block",
]);

export function isWarehouseAllGoodsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return ["1", "true", "yes", "on"].includes(String(env.WAREHOUSE_GALAXUS_ALL_GOODS ?? "").trim().toLowerCase());
}

/** Reasons about the supplier itself: our own pair riding on that supplier's row is free of them. */
const WAREHOUSE_PAIR_SUPPLIER_LIFTS: ReadonlySet<GalaxusAssortmentBlockReason> = new Set(["supplier_disabled", "rei_not_allowlisted"]);

/**
 * Whether our pairs riding on another supplier's row (lib/warehouseCatalog: an old record Galaxus still has) lift
 * this block, as they would on our WHS_ row: the supplier-level blocks always, the kinds of goods only when the
 * warehouse sells all goods (WAREHOUSE_ALL_GOODS_LIFTS).
 */
export function warehousePairLiftsAssortmentBlock(reason: GalaxusAssortmentBlockReason): boolean {
  if (WAREHOUSE_PAIR_SUPPLIER_LIFTS.has(reason)) return true;
  return WAREHOUSE_ALL_GOODS_LIFTS.has(reason) && isWarehouseAllGoodsEnabled();
}

export function galaxusAssortmentBlockReason(
  input: GalaxusAssortmentInput
): GalaxusAssortmentBlockReason | null {
  const reason = galaxusAssortmentBlockReasonRaw(input);
  if (reason && WAREHOUSE_ALL_GOODS_LIFTS.has(reason) && isWarehouseAllGoodsEnabled() && isWarehouseSupplier(input)) return null;
  return reason;
}

function galaxusAssortmentBlockReasonRaw(
  input: GalaxusAssortmentInput
): GalaxusAssortmentBlockReason | null {
  if (!isGalaxusAssortmentPolicyEnabled()) return null;
  if (isGalaxusManuallyBlocked(input.providerKey)) return "manual_block";
  const providerKeyNorm = String(input.providerKey ?? "")
    .trim()
    .toUpperCase();
  if (
    galaxusCategoryBlocklistCategory(input.providerKey) &&
    !CATEGORY_BLOCK_EXEMPT_PROVIDER_KEYS.has(providerKeyNorm)
  ) {
    return "category_block";
  }
  const supplierKey = resolveAssortmentSupplierKey(input);
  if (
    galaxusDisabledSuppliers().has(supplierKey) &&
    !DISABLED_SUPPLIER_EXEMPT_PROVIDER_KEYS.has(providerKeyNorm)
  ) {
    return "supplier_disabled";
  }
  if (
    supplierKey === "rei" &&
    isGalaxusReiAllowlistEnabled() &&
    !isReiGalaxusAllowlisted(input.providerKey) &&
    !isReiGalaxusAllowlisted(input.gtin ? `REI_${String(input.gtin).trim()}` : null)
  ) {
    return "rei_not_allowlisted";
  }

  const kind = classifyGalaxusProductKind({
    title: input.title,
    brand: input.brand,
    sizeRaw: input.sizeRaw,
    supplierKey,
    supplierProductType: input.supplierProductType,
  });
  if (supplierKey === "ner" && isGalaxusNerApparelOnlyEnabled() && !isNerApparelOrShoe(input) && !isNerWornByKind(input, kind)) {
    return "ner_not_apparel";
  }
  const categoryPath =
    (kind === "unknown" ? nerGearPath({ title: input.title, brand: input.brand, sizeRaw: input.sizeRaw, supplierKey }) : null) ??
    galaxusCategoryPathForKind(kind, supplierKey);
  const hasShoeSize = SHOE_SIZE_RE.test(String(input.sizeRaw ?? "").trim());
  const keptItItem = IT_COMPONENT_KEEP_RE.test(`${input.title ?? ""} ${input.brand ?? ""}`);
  if (
    !hasShoeSize &&
    !keptItItem &&
    !CLASSIFIER_ELECTRONICS_SKIP_SUPPLIERS.has(supplierKey) &&
    IT_COMPONENT_PATH_RE.test(categoryPath)
  ) {
    return "electronics";
  }
  if (!hasShoeSize && isItComponent(input)) return "electronics";
  if (!hasShoeSize && isBulkyShippingItem(input)) return "bulky_shipping";
  if (GIFT_CARD_RE.test(`${input.title ?? ""} ${input.supplierProductType ?? ""}`)) return "gift_card";
  if (supplierKey === "bwz" && isBwzShippingUnsafe(input)) return "bulky_shipping";
  if (supplierKey !== "wel" && isFoodItem(input, supplierKey)) return "food";
  // Toys pulled 2026-11-02. Unknown STX kind would otherwise keep a new GTIN.
  if (isOffSheetCollectible(input)) return "non_fashion";
  // Soft toys: always delist (independent of GALAXUS_FASHION_ONLY).
  if (isPlushSoftToy(input)) return "plush";
  if (kind === "plush") {
    const text = `${input.title ?? ""} ${input.supplierProductType ?? ""}`;
    const bareFabricWord = supplierKey === "ner" && !PLUSH_EXPLICIT_TOY_RE.test(text);
    if (!bareFabricWord && !isLicensedMerchNotToy(input)) return "plush";
  }
  // LEGO relisted 2026-11-24 (Christmas long tail). Kind "lego" is fashion-exempt again;
  // 300 CHF price cap still applies. Block reason "lego" kept in the type for stats header.
  // Hobby / toy sweep 2026-11-09 (TCG, games, dolls, fidget, helmets, ASUS, …).
  if (!HOBBY_TOY_EXEMPT_PROVIDER_KEYS.has(providerKeyNorm) && isHobbyToyBlocked(input, kind)) {
    return "hobby_toy";
  }

  const reiAllowlisted =
    supplierKey === "rei" &&
    isGalaxusReiAllowlistEnabled() &&
    (isReiGalaxusAllowlisted(input.providerKey) ||
      isReiGalaxusAllowlisted(input.gtin ? `REI_${String(input.gtin).trim()}` : null));

  // SM Product-type remove list (2026-11-10) — after hobby so overlapping toys keep hobby_toy reason.
  // Exempt: REI allowlist (Jetson / Pi cases) + per-SKU fashion exceptions (Stanley tumbler trial).
  // LEGO relisted 2026-11-24: Galaxus SM list still carries LEGO / LEGO DUPLO / Klemmbausteine,
  // so real LEGO-brand sets skip this gate (price cap + hobby blocks still apply).
  const isLegoSet = normalizeStxBrand(input.brand) === "lego" || /^\s*lego\b/i.test(String(input.title ?? ""));
  if (
    !reiAllowlisted &&
    !isLegoSet &&
    !FASHION_EXEMPT_PROVIDER_KEYS.has(providerKeyNorm) &&
    !POOL_FOOTWEAR_RE.test(String(input.title ?? "")) &&
    matchesGalaxusProductTypeBlocklist({
      supplierProductType: input.supplierProductType,
      categoryPath,
      title: input.title,
    })
  ) {
    return "product_type_block";
  }
  if (isGalaxusFashionOnlyEnabled() && !isLegoSet && !isGalaxusFashionKept(kind, supplierKey, input)) return "non_fashion";

  const consumer = estimateGalaxusConsumerPriceChf(input);
  if (consumer != null) {
    // Fashion-oriented absolute cap; REI allowlist (NVIDIA Jetson / GB10 / prior sellers) only.
    // LEGO: own cap (default 1000 CHF, GALAXUS_LEGO_MAX_RETAIL_CHF) instead of the 300 fashion cap.
    // Keeps 5-figure retired collector sets out (2026-11-24).
    const legoMax = Number(process.env.GALAXUS_LEGO_MAX_RETAIL_CHF ?? 1000);
    const cap = isLegoSet ? (Number.isFinite(legoMax) && legoMax > 0 ? legoMax : 1000) : galaxusMaxRetailChf();
    if (!reiAllowlisted && !PRICE_CAP_EXEMPT_PROVIDER_KEYS.has(providerKeyNorm) && consumer > cap) {
      return "price_outlier";
    }
    // Optional extra: thin StockX asks far above brand retail.
    if (isGalaxusPriceOutlierFilterEnabled() && PRICE_OUTLIER_SUPPLIER_KEYS.has(supplierKey)) {
      const retail = Number(input.brandRetailPrice);
      if (Number.isFinite(retail) && retail > 0 && consumer > retail * galaxusMaxRetailMultiple()) {
        return "price_outlier";
      }
    }
    if (
      consumer > galaxusShoeMaxRetailChfFor(input) &&
      isFootwearKind(kind) &&
      hasFootwearEvidence(input) &&
      isShoeCapInScope(input)
    ) {
      return "shoe_over_cap";
    }
    const ratio = galaxusStxSizeOutlierRatio();
    const median = Number(input.productSizeMedianChf);
    if (supplierKey === "stx" && ratio > 0 && Number.isFinite(median) && median > 0 && consumer >= median * ratio) {
      return "size_price_outlier";
    }
  }
  return null;
}

export type GalaxusAssortmentStats = Record<GalaxusAssortmentBlockReason, number>;

export function createGalaxusAssortmentStats(): GalaxusAssortmentStats {
  return {
    electronics: 0,
    shoe_over_cap: 0,
    size_price_outlier: 0,
    price_outlier: 0,
    bulky_shipping: 0,
    gift_card: 0,
    rei_not_allowlisted: 0,
    plush: 0,
    lego: 0,
    hobby_toy: 0,
    non_fashion: 0,
    manual_block: 0,
    food: 0,
    category_block: 0,
    product_type_block: 0,
    supplier_disabled: 0,
    ner_not_apparel: 0,
  };
}

export function galaxusAssortmentStatsHeaderValue(stats: GalaxusAssortmentStats): string {
  return `electronics=${stats.electronics};shoe_over_cap=${stats.shoe_over_cap};size_price_outlier=${stats.size_price_outlier};price_outlier=${stats.price_outlier};bulky_shipping=${stats.bulky_shipping};gift_card=${stats.gift_card};rei_not_allowlisted=${stats.rei_not_allowlisted};plush=${stats.plush};lego=${stats.lego};hobby_toy=${stats.hobby_toy};non_fashion=${stats.non_fashion};manual_block=${stats.manual_block};food=${stats.food};category_block=${stats.category_block};product_type_block=${stats.product_type_block};supplier_disabled=${stats.supplier_disabled};ner_not_apparel=${stats.ner_not_apparel}`;
}

/** What the article is, not its price nor a switch of ours: these blocks do not lift by themselves. */
const BLOCKS_ABOUT_THE_ARTICLE: ReadonlySet<GalaxusAssortmentBlockReason> = new Set([
  "ner_not_apparel",
  "product_type_block",
  "category_block",
  "non_fashion",
  "hobby_toy",
  "plush",
  "food",
  "electronics",
  "gift_card",
]);

/**
 * NER articles we never put on sale leave the product file too. Since 15.10.2026 they stayed in it (42,000 wallets, bike
 * baskets, bottles…): Galaxus checked, rejected and asked us to remove goods nobody could buy. StockX rows stay whatever
 * the block, and so does any row whose barcode has a pair on our shelf: our own pairs are sold on them.
 */
export function leavesGalaxusProductFile(candidate: any, pairsOnOurShelf: number): boolean {
  if (pairsOnOurShelf > 0) return false;
  const variant = candidate?.variant ?? {};
  const supplierKey = resolveAssortmentSupplierKey({
    supplierKey: candidate?.mapping?.supplierKey ?? null,
    supplierVariantId: variant?.supplierVariantId ?? null,
    providerKey: candidate?.providerKey ?? null,
  });
  if (supplierKey !== "ner") return false;
  const reason = galaxusAssortmentBlockReasonForCandidate(candidate);
  return reason !== null && BLOCKS_ABOUT_THE_ARTICLE.has(reason);
}

/** Feed-candidate adapter shared by master / offer / stock routes. */
export function galaxusAssortmentBlockReasonForCandidate(
  candidate: any,
  stxSizeMedianIndex?: ReadonlyMap<string, number> | null
): GalaxusAssortmentBlockReason | null {
  const sizeKey = stxSizeMedianIndex ? stxSizeProductKey(candidate) : null;
  const variant = candidate?.variant ?? {};
  const product = candidate?.product ?? candidate?.mapping?.kickdbVariant?.product ?? null;
  const toNum = (value: unknown) => {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(String(value));
    return Number.isFinite(n) ? n : null;
  };
  const title = variant?.supplierProductName ?? product?.name ?? null;
  const brand = variant?.supplierBrand ?? product?.brand ?? null;
  const size = feedSizeOf({ sizeRaw: variant?.sizeRaw, supplierVariantId: variant?.supplierVariantId, brand, title });
  const reason = galaxusAssortmentBlockReason({
    providerKey: candidate?.providerKey ?? null,
    supplierVariantId: variant?.supplierVariantId ?? null,
    supplierKey: candidate?.mapping?.supplierKey ?? null,
    gtin: candidate?.gtin ?? variant?.gtin ?? null,
    title,
    brand,
    sizeRaw: size.size,
    supplierProductType: variant?.supplierProductType ?? null,
    suggestedRetailInclVatChf: toNum(variant?.suggestedRetailPriceInclVat),
    purchasePriceExVatChf: toNum(variant?.manualLock ? variant?.manualPrice : null) ?? toNum(candidate?.sellPriceExVat),
    brandRetailPrice: toNum(product?.retailPrice),
    manualNote: variant?.manualNote ?? null,
    productSizeMedianChf: sizeKey ? stxSizeMedianIndex!.get(sizeKey) ?? null : null,
  });
  // A shoe whose UK or US number has no proven European size: the customer would get another size than the one shown.
  if (reason === null && size.unproven && isGalaxusAssortmentPolicyEnabled() && isGalaxusNerApparelOnlyEnabled()) return "ner_not_apparel";
  return reason;
}
