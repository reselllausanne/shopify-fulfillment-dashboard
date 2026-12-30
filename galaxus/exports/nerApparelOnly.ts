import type { GalaxusProductKind } from "@/galaxus/exports/galaxusCategoryPaths";

/**
 * NER (French sport shop) on Galaxus: clothing + shoes, plus bags, eyewear and watch straps.
 * Titles are French (some EN/ES); many shoe titles are model-only ("Veja V-90"),
 * so a shoe size is enough unless the title names bike / outdoor gear.
 * Kill switch: GALAXUS_NER_APPAREL_ONLY=0.
 */

const SHOE_TEXT_RE =
  /\b(chaussures?|baskets?|sneakers?|bottes?|bottines?|boots?|sandales?|tongs?|claquettes?|mules?|sabots?|chaussons?|espadrilles|mocassins?|derbies|ballerines?|shoes?|trainers?|slides?|clogs?|samba|gazelle|superstar|campus|dunk|air max|air force|jordan|yeezy|new balance|gel-\w+|ultraboost|spezial|handball|forum|stan smith|old skool|chuck taylor|crocs|flip[- ]?flops?|slippers?|sandals?|booties|pool slides?)\b/i;

const APPAREL_TEXT_RE =
  /\b(maillots?|cuissards?|vestes?|gilets?|doudounes?|pantalons?|shorts?|collants?|t-?shirts?|tee-?shirts?|tees?|d[ée]bardeurs?|tops?|sweats?|sweat-?shirts?|hoodies?|pulls?|pullovers?|polaires?|softshell|hardshell|coupe-?vent|jupes?|jupe-?short|robes?|brassi[eè]res?|soutiens?-?gorge|culottes?|boxers?|cale[çc]ons?|slips?|strings?|chaussettes|socquettes|socks?|manchettes|jambi[eè]res|sous-?v[eê]tements?|parkas?|anoraks?|combinaisons?|blousons?|chemises?|polos?|leggings?|tights|baselayer|base layer|casquettes?|caps?|bonnets?|beanies?|gants|gloves?|moufles|tour de cou|cache-?cou|bandeaux?|bandanas?|cagoules?|jammers?|bikinis?|trifonctions?|surv[eê]tements?|jogging|joggers?|cargo|jeans?|chinos?|kimonos?|ponchos?|v[eê]tements?|jacket|jackets|pants|trousers|shirts?|sweater|fleece|vest|bra|bodysuit|onesie|pyjamas?|peignoirs?|chapeaux?|bobs?|visi[eè]res?|neck warmers?|neck gaiters?|gaiters?|guêtres?|overshoes|pant|bib ?tights?|bib ?shorts?|trikots?|jerseys?|snapbacks?|trucker|hats?|headbands?|czapka|flexi chute|ceramiwarm|suunto (?:athletic|ath\d)|watch bands?|wb loop|silicone straps?|(?:loop|textile|nylon) straps?|coats?|manteaux?|tracksuits?|dress(?:es)?|skirts?|skorts?|cardigans?|jumpers?|sweaters?|swimsuits?|swimwear|swim ?(?:trunks|shorts)|rompers?|panties|thongs?|briefs|raincoats?|windbreakers?|overshirts?|blazers?|suits?|jumpsuits?|mittens?|leotards?|body|bodies|(?:long|short)[- ]sleeve|sleeveless|balaclavas?|scarf|scarves|berets?|(?:arm|leg|knee|calf) warmers?|(?:long|ski) socks)\b|^haut\b/i;

const GEAR_TEXT_RE =
  /\b(cha[iî]nes?|plateaux?|selles?|bo[iî]tiers?|p[ée]dal\w*|tiges?|roues?|pneus?|cassettes?|disques?|rotors?|guidons?|potences?|cintres?|cadres?|fourches?|rayons?|jantes?|moyeux?|c[aâ]bles?|gaines?|plaquettes?|casques?|lunettes?|masques?|sacs?|sacoches?|bidons?|gourdes?|pompes?|outils?|kits?|adaptateurs?|roulements?|amortisseurs?|d[ée]railleurs?|manettes?|leviers?|freins?|[ée]triers?|chambres?|valves?|spray|imperm[ée]abilisant|rechange|lessive|nettoyant|b[aâ]tons?|genouill[eè]res?|coudi[eè]res?|prot[eè]ges?|dorsale|sabots? (?:de )?protection|montres?|entretoises?|flasques?|inflator|cartouches?|pr[ée]sentoirs?|home trainers?|tapis|sangles?|trousses?|r[ée]troviseurs?|brosses?|stickers?|autocollants?|paniers?|tables?|shoe shields|gilets? (?:de |d')?(?:protection|hydratation)|coques?|films?|extracteurs?|tente|matelas|r[ée]chaud|lampe|[ée]clairage|compteur|support|antivol|porte|skis?|fixations?|raquettes?|ballons?|poign[ée]es?|grips?(?! sneakers)|d[ée]monte|patins?|cales|boyau|tubeless|housses?|insoles?|cleats|buckles?|semelles?|(?:shoe|boots?|cosmetic|wash|lunch|top tube|snowboard|frame|toiletry|glove) ?bags?|heel cups?|arch supports?|(?:phone|pencil|laptop) cases?|screen protectors?|talonnettes?|toe covers?|couvre-?chaussures?)\b|visi[eè]re (?:magn|de rechange)|\b(troy lee|leatt|kini|kask|o'neal)\b.*visi[eè]re/i;

/** Spare parts / accessories for another product: always gear, wherever the noun sits. */
const PART_FOR_RE =
  /\bpour (?:casques?|outils?|masques?|porte-?bagages?|lampes?|frontales?|tikk\w*|v[ée]los?|guidons?|selles?)\b|\bde (?:rechange|remplacement)\b|\br[ée]paration\b|\bfilets?\b/i;

/** Fashion-adjacent accessories kept when they are the product noun (bags, sunglasses/lenses/goggles, watch straps). */
const ACCESSORY_KEEP_RE =
  /\b(brillen?|schwimmbrillen?|fahrradbrillen?|julbo|azr|oakley|uvex sportstyle|backpacks?|rucksacks?|duffl?e(?:l)? ?(?:bags?)?|duffel|(?:waist|hip|belt|bum) ?(?:bags?|packs?)|sunglasses|glasses|goggles|replacement lenses|sacs?(?! (?:de (?:couchage|cadre|selle|guidon|top ?tube|potence)|(?:de )?porte-?bagages?))|duffel|(?:sacs?|ceintures?) banane|trousses? de toilette|lunettes?|masques?|verres? de (?:remplacement|rechange)|[ée]crans? de (?:remplacement|rechange)|bracelets?)\b/i;
const BIKE_ACCESSORY_RE = /\bpour (?:v[ée]los?|vtt|roues?|cadres?|guidons?|selles?|porte-?bagages?)\b/i;

const VOLUME_BAG_RE = /\(\d{2,3}(?:\+\d{2})? ?l\)|\b\d{2,3}(?:\+\d{2})? ?l\b.*\bbag\b|\b(?:duffle|duffel)\b|\bBlack Hole\b/i;
const VOLUME_NOT_BAG_RE = /\b(tentes?|tents?|coolers?|glaci[eè]res?|bidons?|bottles?|bouteilles?|tanks?|r[ée]servoirs?|barrels?|canisters?|cartridges?|boxes|box|bo[iî]tes?|bladder|poche [àa] eau|hydration|reservoir|sleeping|couchage|stoves?|r[ée]chaud|lampes?|lamps?|lights?)\b/i;
const RACK_BAG_RE = /\b(rack|pannier|roller|taschen|luggage|porte-?bagages?|sacoches?|frame bag|saddle bag)\b/i;

/** Jersey + pant bundles sold as "Kit Maillot …". */
const APPAREL_KIT_RE = /^kit (?:maillot|tenue)/i;

/**
 * Off the Tali sheet even when a 16–52 size looks like a shoe, or when "sac" / "bracelet"
 * would otherwise count as a kept accessory. New catalog rows, not only the key blocklist.
 * Sport-watch straps (Garmin, Suunto, "bracelet de montre") stay.
 */
const NER_OFFSHEET_RE =
  /\b((?:face|protective|dust|hygiene) masks?|masques? (?:de protection|hygi[eè]nique)|couronnes?|pignons?|sprockets?|pannier racks?|porte-?v[ée]los?|jeux? de direction|lithium packs?|dry sacks?|sacs? [ée]tanches?|wash bags?|pencil cases?|trousses? de toilette)\b|\bcl[ée]s?\s+allen\b|\ballen\s+keys?\b|\bnecklaces?\b|\bearrings?\b|\bpendentifs?\b|\bboucles?\s+d['’]oreilles?\b/i;
/** Generic words that are off-sheet alone, but only a modifier in a garment title ("Ring sandals", "Chainring T-shirt"). */
const SOFT_OFFSHEET_RE = /\b(?:rings?|bagues?|colliers?|chainrings?|screws?)\b/i;
const TOWEL_RE = /\b(towels?|serviettes?|handt(?:uch|ücher))\b/i;
const JEWELRY_BRACELET_RE = /\bbracelets?\b/i;
const WATCH_STRAP_RE = /\b(garmin|polar|suunto|coros|wahoo|montres?|watch)\b/i;

/** Clothing sizes (S, M, L, XL, 2XL, "M/L", "32, M"). English NER titles ("Fox Flexair Pant") carry no French noun. */
const APPAREL_SIZE_RE = /(?:^|[\s,/])(?:KID)?(?:[2-5]?X{0,3}[SL]|XS|M)(?=$|[\s,/])/i;
const AGE_SIZE_RE = /(?:^|[\s,/])\d{1,2}(?:[-–]\d{1,2})?\s?(?:YEARS?|YRS?|MONTHS?|MOIS|ANS)(?:$|[\s,/-])|\d+\s?MONTHS?-\d+\s?YEARS?/i;
const SHOE_RANGE_SIZE_RE = /^(?:1[6-9]|[2-4]\d|5[0-2])\s?[-/]\s?(?:1[6-9]|[2-4]\d|5[0-2])$/;
const SHOE_SIZE_RE = /^(?:EU\s*)?(1[6-9]|[2-4]\d|5[0-2])(?:[.,]5)?(?:\s?[123]\/3|\s?[⅓⅔])?$|^(?:US|UK)\s*\d/i;

function isNerOffSheet(title: string): boolean {
  if (NER_OFFSHEET_RE.test(title)) return true;
  if (SOFT_OFFSHEET_RE.test(title) && !APPAREL_TEXT_RE.test(title) && !SHOE_TEXT_RE.test(title)) return true;
  // Plain towels are off-sheet; "Towel" as a fabric in a garment title ("Towel short sleeve T-shirt") stays.
  if (TOWEL_RE.test(title) && !APPAREL_TEXT_RE.test(title)) return true;
  return JEWELRY_BRACELET_RE.test(title) && !WATCH_STRAP_RE.test(title);
}

export function isGalaxusNerApparelOnlyEnabled(): boolean {
  return String(process.env.GALAXUS_NER_APPAREL_ONLY ?? "").trim() !== "0";
}

/** Gear words that only name the product when no garment or shoe noun is present ("Kit 3 Stripes shorts", "Ski Life II jacket", "Grip booties", "Cable Jumper sweater"). */
/**
 * English NER titles end with the product noun. These nouns win over a garment word earlier in the
 * title ("Body Geometry insole", "Daisy ring", "Mini Wool cleats").
 * Kept bags (backpack, duffel, waist bag, sac) are decided by ACCESSORY_KEEP_RE before this check.
 */
const TRAILING_GEAR_NOUN_RE =
  /\b(?:insoles?|cleats|(?:shoe|boots?|cosmetic|wash|lunch|top tube|snowboard|frame|toiletry|glove) ?bags?|umbrellas?|rings?|earrings|necklaces?|watch|keychains?|pins?|(?:phone|pencil|laptop) cases?)\s*$/i;

/** Fashion bags, belts and wallets (Mode > Accessoires): kept. Sport/cycling/travel bags stay off. */
const FASHION_BAG_NOUN_RE =
  /\b(?:handbags?|shoulder bags?|tote(?: bags?)?|cross ?body|crossover|shopper(?: bags?)?|messenger bags?|clutch|bum ?bags?|belt bags?|waist bags?|hip bags?|wallets?|purses?|card ?holders?|belts?|hobo)\b|\bbag\s*$/i;
const SPORT_BAG_RE =
  /\b(?:frame|saddle|top ?tube|handlebar|racket|padel|tennis|snowboard|boots?|shoes?|lunch|wash|cosmetic|toiletry|trolley|laptop|dry|golf|ski|hockey|goalkeeper|glove|tool|hydration|nutrition|camera|phone|roller|boarding|travel|sleeping|stem|gym|football|pump|stabilizer|fins?|snorkel\w*|organizer|mesh|thermal)\b[^,]*\b(?:bags?|sacks?)\b|\b(?:drive|gates|carbon|transmission)\b[^,]*\bbelts?\b/i;

/**
 * Sport bags that are worn or carried come back (Théo 2026-12-10: "les sacs de sport peuvent revenir …
 * du moment que ça se porte"): racket / padel, shoe and boot bags, gym / team / duffel bags, hydration
 * packs, swim mesh bags, camera / laptop shoulder bags. Still off: anything mounted on a bike or a rack,
 * luggage on wheels, board / ski sleeves, sleeping bags, wash / lunch / tool / cooler cases.
 */
const WORN_SPORT_BAG_RE =
  /\b(?:rackets?|racquets?|padel|tennis|squash|badminton|shoes?|boots?|gym|duffel|duffle|holdall|team|sports?|training|football|rugby|handball|basketball|hydration|camera|laptop|mesh|swim|kit|tour|travel|weekend(?:er)?|shoulder|fitness|yoga|boxing|climbing|rope)\b[^,]*\b(?:bags?|packs?|backpacks?|rucksacks?)(?:\s+\d{1,3}(?:[.,]\d+)?\s?l)?\s*$/i;
const NOT_WORN_BAG_RE =
  /\b(?:trolley|rollers?|wheel\w*|wheelie|sleeves?|racks?|panniers?|frame|saddle|handlebar|top ?tube|stem|carrier|sleeping|couchage|snowboards?|skis?|boards?|wash|toiletry|cosmetic|lunch|tools?|pump|nutrition|organi[sz]er|cooler|thermal|golf|dry|phone|tablet|battery|insulated|bottle|helmet|glove|goalkeeper|stick|hockey|lacrosse|bow|arrow|rifle|fishing|rod|tent|chair|ball ?(?:bags?|carrier))\b/i;

const SOFT_GEAR_WORD_RE = /^(?:kits?|skis?|grips?|c[aâ]bles?)$/i;

/** First gear hit; soft gear words are skipped when a garment/shoe noun is in the title. */
function firstGearAt(title: string, hasWear: boolean): number {
  const re = new RegExp(GEAR_TEXT_RE.source, GEAR_TEXT_RE.flags.includes("g") ? GEAR_TEXT_RE.flags : `${GEAR_TEXT_RE.flags}g`);
  let m: RegExpExecArray | null;
  while ((m = re.exec(title))) {
    if (!(hasWear && SOFT_GEAR_WORD_RE.test(m[0]))) return m.index;
    if (m[0] === "") re.lastIndex += 1;
  }
  return -1;
}

function firstMatchAt(re: RegExp, text: string): number {
  const m = re.exec(text);
  return m ? m.index : -1;
}

/**
 * The product noun comes first in NER titles ("Selle … Slide Control", "Chaussures Pédales Plates"),
 * so whichever of gear vs. clothing/shoe wording appears first decides; ties go to gear.
 */
export function isNerApparelOrShoe(input: { title?: string | null; sizeRaw?: string | null }): boolean {
  const title = String(input.title ?? "");
  // NER shoe sizes carry a French-sizing suffix ("38FR").
  const size = String(input.sizeRaw ?? "").trim().replace(/\s?FR$/i, "");
  if (isNerOffSheet(title)) return false;
  // Rucksacks named only by brand + volume ("The North Face Base Camp (50 l)"); rack/pannier bags stay off.
  if (
    VOLUME_BAG_RE.test(title) &&
    !RACK_BAG_RE.test(title) &&
    !BIKE_ACCESSORY_RE.test(title) &&
    !VOLUME_NOT_BAG_RE.test(title) &&
    firstMatchAt(GEAR_TEXT_RE, title) < 0
  ) {
    return true;
  }
  if (WORN_SPORT_BAG_RE.test(title) && !NOT_WORN_BAG_RE.test(title) && !RACK_BAG_RE.test(title) && !BIKE_ACCESSORY_RE.test(title)) {
    return true;
  }
  const wearHits = [firstMatchAt(SHOE_TEXT_RE, title), firstMatchAt(APPAREL_TEXT_RE, title)].filter((i) => i >= 0);
  const wearAt = wearHits.length ? Math.min(...wearHits) : -1;
  const gearAt = firstGearAt(title, wearAt >= 0);
  const accessoryAt = firstMatchAt(ACCESSORY_KEEP_RE, title);
  if (
    accessoryAt >= 0 &&
    (gearAt < 0 || accessoryAt <= gearAt) &&
    (wearAt < 0 || accessoryAt <= wearAt) &&
    !BIKE_ACCESSORY_RE.test(title)
  ) {
    return true;
  }
  if (PART_FOR_RE.test(title)) return false;
  if (TRAILING_GEAR_NOUN_RE.test(title.trim())) return false;
  if (gearAt < 0 && FASHION_BAG_NOUN_RE.test(title) && !SPORT_BAG_RE.test(title) && !BIKE_ACCESSORY_RE.test(title)) return true;
  if (gearAt >= 0 && (wearAt < 0 || gearAt <= wearAt) && !APPAREL_KIT_RE.test(title)) return false;
  if (wearAt >= 0) return true;
  return SHOE_SIZE_RE.test(size) || SHOE_RANGE_SIZE_RE.test(size) || APPAREL_SIZE_RE.test(size) || AGE_SIZE_RE.test(size);
}

/** Worn on the body, or carried on the back: what Galaxus and Théo agreed for NER. Watches, jewellery and luggage are not in it. */
const NER_WORN_KINDS = new Set<GalaxusProductKind>([
  "sneakers", "football_boots", "ballerinas", "espadrilles", "pumps", "slippers", "boots", "halbschuhe", "hiking_boots", "sandals", "flip_flops",
  "running_shoes", "trail_shoes", "climbing_shoes", "bike_shoes", "golf_shoes", "tennis_shoes", "indoor_shoes", "water_shoes", "rain_boots",
  "apparel", "arm_warmers", "light_jacket", "shorts", "trousers", "underwear", "socks", "sport_socks", "outdoor_jacket", "rain_jacket", "winter_jacket",
  "running_jacket", "bike_jacket", "bike_jersey", "swim_trunks", "swimsuit", "outdoor_pants", "bike_pants", "outdoor_shirt", "functional_shirt", "pullover",
  "tshirt", "hemd", "vest", "base_layer_top", "base_layer_bottom", "beanie", "headband", "cap", "hat", "gaiters", "sport_bra", "ski_mask", "dress",
  "gloves", "scarf", "belt", "skirt", "blouse", "jeans", "coat", "suit", "jumpsuit", "bodysuit", "bikini", "bra", "pajama", "hosiery", "wristband",
  "backpack", "waist_bag", "sunglasses",
]);
/** "Buckle", "grip" name a detail on a shoe or a glove ("Birkenstock Madrid Big Buckle", "Hestra Ergo Grip"). */
const DETAIL_WORD_RE = /^(?:buckles?|grips?|kits?|skis?|c[aâ]bles?|valves?|disques?|selles?)$/i;

/** "9" or "10.5" alone is a US or a UK size, nobody knows which: a shoe comes back only with a European size. */
const EU_SHOE_SIZE_RE = /^(?:EU ?)?(?:1[6-9]|[2-4]\d|5[0-2])(?!\d)|^\d \d\/\d{2}$|^\d{2}[12]\/3|^W?\d{0,2}WIDE ?\d{0,2}$/i;
const SHOE_KINDS = new Set<GalaxusProductKind>([...NER_WORN_KINDS].filter((k) => /shoes$|boots$|^(?:sneakers|ballerinas|espadrilles|pumps|slippers|halbschuhe|sandals|flip_flops)$/.test(k)));
/** "L(59-62CM)", "S(51-54CM)": the size of a helmet. */
const HEAD_SIZE_RE = /\(?\b(?:4[6-9]|5\d|6[0-5])(?:[.,]\d)?\s?-\s?(?:4[6-9]|5\d|6[0-6])(?:[.,]\d)?\s?CM\)?/i;

/**
 * isNerApparelOrShoe reads French and English nouns only. "CMP Fleecejacke" in 152CM, "REUSCH Herren Skihandschuhe", "Barts Witzia",
 * "Fjällräven Räven 28" or a Shimano shoe in "WIDE41" were blocked although they are clothes, shoes and backpacks: some
 * 31,000 articles on 30.12.2026. The category, read from the German noun, the maker or the size, decides for them.
 */
export function isNerWornByKind(input: { title?: string | null; sizeRaw?: string | null }, kind: GalaxusProductKind): boolean {
  if (!NER_WORN_KINDS.has(kind)) return false;
  const title = String(input.title ?? "");
  const size = String(input.sizeRaw ?? "").trim();
  if (!size || isNerOffSheet(title) || /\b(?:pendants?|silver 925|handkerchiefs?)\b/i.test(title)) return false;
  if (SHOE_KINDS.has(kind) && !EU_SHOE_SIZE_RE.test(size)) return false;
  if (kind === "apparel" && HEAD_SIZE_RE.test(size)) return false;
  if (PART_FOR_RE.test(title) || TRAILING_GEAR_NOUN_RE.test(title.trim()) || BIKE_ACCESSORY_RE.test(title) || RACK_BAG_RE.test(title)) return false;
  for (const m of title.matchAll(new RegExp(GEAR_TEXT_RE.source, "gi"))) {
    const supportBra = /^support$/i.test(m[0]) && (kind === "sport_bra" || kind === "bra");
    if (!DETAIL_WORD_RE.test(m[0]) && !supportBra) return false;
  }
  return true;
}
