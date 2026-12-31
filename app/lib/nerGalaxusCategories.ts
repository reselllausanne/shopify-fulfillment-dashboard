import { isNerGearInGarmentSize, nerGearCategoryPath } from "@/galaxus/exports/nerGearCategories";
import type { GalaxusProductKind } from "@/galaxus/exports/galaxusCategoryPaths";

/**
 * NER (French sport shop) titles lead with a French product noun ("Maillot Manches Courtes …",
 * "Cuissard Court …", "Paire de Chaussettes …"); the English regexes in productClassification
 * miss them, which sent jerseys and bib shorts to the Sneakers default.
 * Targets the leaves on Galaxus's fashion list (Velotrikot, Velohosen, Outdoorjacken, …).
 */

type NerRule = { pattern: RegExp; kind: GalaxusProductKind | ((title: string) => GalaxusProductKind | null) };

const BIKE_RE = /\b(v[ée]lo|vtt|cyclisme|gravel|route|bib|enduro|mtb|bmx)\b/i;
const RAIN_RE = /\b(imperm[ée]able|pluie|coupe-?pluie|gore-?tex|hardshell|rain)\b/i;
const WIND_RE = /\b(coupe-?vent|windbreaker|wind)\b/i;
const INSULATED_RE = /\b(doudoune|isol[ée]e|synth[ée]tique|down|puffer|primaloft|thermo)\b/i;
const SLEEVELESS_RE = /\bsans manches\b/i;
const RUNNING_RE = /\b(running|run|course|trail|marathon)\b/i;
const SKI_RE = /\b(ski|snowboard|freeride)\b/i;
const MEN_RE = /\b(homme|men|garçon|boy)\b/i;

function jacketKind(title: string): GalaxusProductKind {
  if (SLEEVELESS_RE.test(title)) return "vest";
  if (SKI_RE.test(title)) return "ski_jacket";
  if (INSULATED_RE.test(title)) return "winter_jacket";
  if (BIKE_RE.test(title)) return "bike_jacket";
  if (RAIN_RE.test(title)) return "rain_jacket";
  if (RUNNING_RE.test(title)) return "running_jacket";
  if (WIND_RE.test(title)) return "light_jacket";
  return "outdoor_jacket";
}

function pantsKind(title: string): GalaxusProductKind {
  if (BIKE_RE.test(title)) return "bike_pants";
  if (SKI_RE.test(title)) return "ski_pants";
  if (/\b(jeans?|chinos?|cargo|jogging|joggers?|surv[eê]tement)\b/i.test(title)) return "trousers";
  return "outdoor_pants";
}

function shortsKind(title: string): GalaxusProductKind {
  return BIKE_RE.test(title) ? "bike_pants" : "shorts";
}

function shoeKind(title: string): GalaxusProductKind {
  if (/\brandonn[ée]e|hiking|approche\b/i.test(title)) return "hiking_boots";
  if (/\btrail\b/i.test(title)) return "trail_shoes";
  if (/\b(running|course)\b|(?:lauf|neutral|stabilitäts)schuhe?\b/i.test(title)) return "running_shoes";
  if (/\bescalade\b/i.test(title)) return "climbing_shoes";
  return "sneakers";
}

/** Makers whose shoes, when the title has no noun, are for the bike ("Shimano XC302", "Sidi Genius 10"). */
const BIKE_SHOE_BRANDS = /^(?:shimano|sidi|gaerne|northwave|fizik|fi'zi:k|lake|dmt|crankbrothers|suplest|nimbl|udog|giro|bontrager|mavic|specialized|scott|met|force|luck|spiuk)$/i;

/**
 * Sport shoes with a Galaxus type of their own. Until 30.12.2026 they left as "Sneakers", climbing "chaussons" as house
 * shoes and wellingtons as "Boots + Stiefel". Null: an ordinary shoe.
 */
export function nerSportShoeKind(title: string, brand?: string | null): GalaxusProductKind | null {
  const t = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/\bchaussons? d.escalade\b|\bescalade\b|\b(?:climbing|bouldering) shoes?\b|kletterschuh/i.test(t)) return "climbing_shoes";
  if (/\bgolf\b(?! (?:le fleur|wang))|golfschuh/i.test(t)) return "golf_shoes";
  if (/\bchaussures? (?:de |d.)?ski\b|\bski ?boots?\b|skischuh/i.test(t)) return "ski_boots";
  if (/\bchaussures? (?:de |pour )?(?:velo|vtt|cyclisme|gravel|triathlon|bmx|spinning)\b|\bchaussures? (?:de )?route\b(?!.*\b(?:running|course)\b)|\b(?:road|mtb|cycling|gravel|bike|triathlon|spinning|bmx) shoes?$|(?:fahrrad|rennrad|velo|mtb|rad)-?schuh/i.test(t)) return "bike_shoes";
  if (/\b(?:tennis|clay(?: court)?|all ?court|hard ?court|padel|squash|badminton) shoes?$|tennisschuh|\bchaussures? (?:de )?(?:tennis|padel)\b/i.test(t)) return "tennis_shoes";
  if (/\b(?:indoor(?: court)?|handball|volleyball|court|futsal) shoes?$|hallenschuh|\bchaussures? (?:de )?(?:hand(?:ball)?|volley(?:ball)?|salle)\b/i.test(t)) return "indoor_shoes";
  if (/\b(?:water|aqua|beach|swim) ?shoes?$|(?:aqua|bade|wasser)-?schuh|\bneoprene (?:booties|boots|shoes)$|\bchaussures? (?:aquatiques?|d.eau)\b/i.test(t)) return "water_shoes";
  if (/\b(?:rain|rubber|wellington) ?boots?\b|gummistiefel|\bbottes? de pluie\b|\bwell(?:ies|ingtons?)$/i.test(t)) return "rain_boots";
  if (brand && BIKE_SHOE_BRANDS.test(brand.trim()) && !/\b(?:shoes?|chaussures?|boots?|sandals?|slides?|trail|hik\w*|run\w*|sneakers?|socks?|inserts?|insoles?|pads?|protectors?|closures?|buckles?|covers?|cleats?)\b/i.test(t)) return "bike_shoes";
  return null;
}

function swimKind(title: string): GalaxusProductKind {
  if (/\b(jammer|slip de bain|boxer de bain|short de bain)\b/i.test(title)) return "swim_trunks";
  return MEN_RE.test(title) ? "swim_trunks" : "swimsuit";
}

/**
 * "unknown" as an answer means: we know what it is, and it is not fashion. Its category comes from nerGearCategories.ts;
 * whether it is offered stays with the assortment policy (Galaxus asked for fashion only on 13.10.2026, and for wallets,
 * key rings, protectors… to be removed on 10.11.2026).
 */
const NOT_FASHION: GalaxusProductKind = "unknown";

function ponchoKind(title: string): GalaxusProductKind | null {
  if (/\b(cm|microfib\w*|towel|bath|beach|surf|changing|disney|robe)\b/i.test(title)) return NOT_FASHION;
  return /\b(rain|waterproof|ripstop|sil|nano|storm|hiking|pluie|regen|bike|cycling|v[ée]lo|cloak|membrane|emergency|ferrino|tatonka|joluvi|treeland|fjällräven|lifeventure)\b/i.test(title) ? "rain_jacket" : null;
}

/** Order matters on ties: specific multi-word nouns before their generic head noun. */
const NER_RULES: NerRule[] = [
  {
    pattern:
      /^(?:paire de |lot de \d+ )?(?:casques?(?! d['’ ]?[ée]coute)|masques?|lunettes de (?:natation|ski)|bidons?|porte-?\s?bidons?|bouteilles?|gourdes?|tentes?|matelas|sacs? de couchage|lampes?|cadenas|antivols?|compteurs?|genouill[èe]res?|coudi[èe]res?|prot[èe]ge-?\S*|protections?(?! (?:jacket|vest|pants?|shorts?|tee|hoody?))|dorsales?|baudriers?|porte-?\s?bagages?|garde-?\s?boue|paniers?|serviettes?|combinaisons? n[ée]opr[èe]nes?|gilets? (?:de sauvetage|airbag|de protection)|portefeuilles?|porte-?\s?(?:cartes|cl[ée]s|monnaie))\b/i,
    kind: NOT_FASHION,
  },
  { pattern: /\b(manchettes|manchons|jambi[èe]res|couvre-?\s?mollets)\b/i, kind: "arm_warmers" },
  { pattern: /\bsemelles? (?:int[ée]rieures?|de propret[ée]|sidas|orthop[ée]diques?)|^(?:paire de )?semelles?\b/i, kind: "insoles" },
  { pattern: /^(?:paire de )?lacets\b/i, kind: "laces" },
  { pattern: /\bwatch (?:hat|cap|beanie)\b/i, kind: "beanie" },
  { pattern: /^bracelets? (?:de )?montres?\b/i, kind: "watch_strap" },
  { pattern: /^(?:bandanas?|foulards?)\b/i, kind: "scarf" },
  { pattern: /^gant (?:enfant|homme|femme|v[ée]lo|vtt|ski|unisexe)\b|\bmitaines?\b/i, kind: "gloves" },
  { pattern: /\b(?:chapeaux?|bobs?)\b/i, kind: "hat" },
  { pattern: /\bsur-?pantalons?\b/i, kind: "outdoor_pants" },
  { pattern: /\bsunglasses\b(?! (?:strap|pin|case))/i, kind: "sunglasses" },
  { pattern: /\bbags?\b(?!.*\bcovers?\b)/i, kind: "bag" },
  { pattern: /\b(maillots? de bain|slips? de bain|boxers? de bain|shorts? de bain|jammers?|bikinis?|une pi[eè]ce)\b/i, kind: swimKind },
  { pattern: /\b(sous-?maillots?|maillots? de compression|baselayer|base layer|maillots? technique|haut technique)\b/i, kind: "base_layer_top" },
  { pattern: /\b(combinaisons? trifonction|trifonctions?|trisuit)\b/i, kind: "bike_jersey" },
  { pattern: /\bcuissards?\b/i, kind: "bike_pants" },
  { pattern: /\bcouvre-?\s?chaussures?\b/i, kind: "gaiters" },
  { pattern: /\bmaillots?\b/i, kind: (t) => (/\b(football|domicile|ext[ée]rieur|foot)\b/i.test(t) ? "tshirt" : "bike_jersey") },
  { pattern: /\bdoudounes?\b/i, kind: (t) => (SLEEVELESS_RE.test(t) ? "vest" : "winter_jacket") },
  { pattern: /\b(vestes?|blousons?|parkas?|anoraks?|jackets?|softshell|hardshell)\b/i, kind: jacketKind },
  { pattern: /\bgilets?\b/i, kind: "vest" },
  { pattern: /\b(polaires?|sweats?|sweat-?shirts?|sweatshirts?|hoodies?|pulls?|pullovers?)\b/i, kind: "pullover" },
  { pattern: /\b(brassi[eè]res?|soutiens?-?gorge|bras?|bralettes?)\b/i, kind: "sport_bra" },
  // "Slip-Ins" (Skechers) and "Slip-On" are ways to put a shoe on, not briefs.
  { pattern: /\b(sous-?v[eê]tements?|cale[çc]ons?|boxers?|slips?(?![- ]?(?:ins?|ons?|resist\w*)\b)|culottes?|strings?)\b/i, kind: "underwear" },
  { pattern: /\b(collants?|leggings?|tights)\b/i, kind: "trousers" },
  { pattern: /\b(pantalons?|pants|trousers|jeans?)\b/i, kind: pantsKind },
  // "Short sleeve T-shirt" / "short-sleeve polo": a sleeve length, not a pair of shorts.
  { pattern: /\b(shorts|short(?![- ]?sleeves?\b)|jupe-?short)\b/i, kind: shortsKind },
  { pattern: /\b(chemises?)\b/i, kind: "hemd" },
  { pattern: /\b(tee-?shirts?|t-?shirts?|tees?|d[ée]bardeurs?|tops?|polos?|haut)\b/i, kind: "tshirt" },
  { pattern: /\b(jupes?|robes?)\b/i, kind: "dress" },
  { pattern: /\b(chaussettes|socquettes|socks?)\b/i, kind: "sport_socks" },
  { pattern: /\b(gants|moufles|gloves?)\b/i, kind: "gloves" },
  { pattern: /\b(casquettes?|caps?|visi[eè]res?)\b/i, kind: "cap" },
  { pattern: /\b(bonnets?|beanies?)\b/i, kind: "beanie" },
  { pattern: /\b(bandeaux?|headbands?)\b/i, kind: "headband" },
  { pattern: /\b(tours? de cou|cache-?cou|cagoules?|buff)\b/i, kind: "ski_mask" },
  { pattern: /\b(sacs? [àa] dos|backpack)\b/i, kind: "backpack" },
  { pattern: /\b(sacs? banane|ceintures? banane)\b/i, kind: "waist_bag" },
  { pattern: /\b(sacs?|duffel|sacoches?)\b/i, kind: "bag" },
  { pattern: /\blunettes de soleil\b|\blunettes(?! de natation| de ski)\b/i, kind: "sunglasses" },
  { pattern: /\b(sandales?|claquettes?|sandalias)\b/i, kind: "sandals" },
  { pattern: /\btongs?\b/i, kind: "flip_flops" },
  { pattern: /\b(chaussons?|mules?|sabots?)\b/i, kind: "slippers" },
  { pattern: /\b(bottes?|bottines?|boots?)\b/i, kind: "boots" },
  { pattern: /\bslip-?ins?\b/i, kind: shoeKind },
  // French "baskets" are sneakers; an English "basket" hangs on a bike.
  { pattern: /\b(chaussures?|baskets)\b|^basket\b/i, kind: shoeKind },
];

function firstMatchAt(re: RegExp, text: string): number {
  const m = re.exec(text);
  return m ? m.index : -1;
}

function coatKind(title: string): GalaxusProductKind {
  if (RAIN_RE.test(title)) return "rain_jacket";
  if (INSULATED_RE.test(title)) return "winter_jacket";
  return "light_jacket";
}

function pantsKindEn(title: string): GalaxusProductKind {
  if (/\b(sweat|jogg\w*|track|fleece|chino|cargo|denim)\b/i.test(title) && !BIKE_RE.test(title) && !SKI_RE.test(title)) return "trousers";
  return pantsKind(title);
}

/**
 * English NER titles (tradeinn feed, most of the catalogue) read "<Brand> <model> <descriptors> <noun>",
 * e.g. "Puma Ess Tape short sleeve T-shirt", "Golden catch Boots bag", "Vola Top base layer pants".
 * The product noun is the LAST word, so "earliest noun wins" picked the descriptor (Shorts for every
 * short-sleeve T-shirt, Boots for a boot bag, Pullover for sweat pants) and unknown English nouns fell
 * to the Sneakers default (sunglasses, neck warmers, flip flops). Anchored at the end of the title;
 * multi-word nouns before their head noun. Only kinds that already have a category path.
 */
const EN_TAIL_RULES: NerRule[] = [
  // Not fashion, or a type Galaxus asked to remove. Before the clothing nouns: "life jacket", "sleeping bag", "shin guards".
  {
    pattern:
      /\b(?:helmets?|goggles|(?:face ?)?masks?|(?:replacement )?lens(?:es)?|(?:glasses|spectacle|optical)(?: \w+)? frames?|frames?|reading glasses|glasses nose bridge|wallets?|purses?|card ?holders?|money clips?|key ?(?:chains?|rings?|holders?|fobs?)|cases?|bottles?|flasks?|towels?|blankets?|pillows?|cushions?|sleeping bags?|(?<!rash ?)guards?|protectors?|protections?|(?:knee|elbow|shoulder|hip|ankle|shin) pads?|(?:knee|elbow|ankle|wrist|back|thigh|lumbar|shoulder) (?:supports?|braces?|sleeves?|straps?)|harness(?:es)?|life ?jackets?|life ?vests?|buoyancy aids?|wetsuits?|dry ?suits?|neoprene (?:booties|suits?)|(?:face|nose) bridges?|panniers?|baskets?(?: mount)?|racks?|holders?|adapters?|mounts?|(?:rain|helmet|seat|saddle|suitcase|laptop|backpack|bag|basket|bike|skates?|wheel|mattress|pillow|cushion) covers?|(?<!-)locks?|padlocks?|patch(?:es)?|stickers?|closures?|laptop sleeves?|suspenders|earmuffs?|aprons?|tents?|(?:yoga|sleeping|camping|exercise|fitness|floor|bath|play) mats?)$/i,
    kind: NOT_FASHION,
  },
  { pattern: /\b(?:arm|leg|knee|calf) ?(?:warmers?|sleeves?)$/i, kind: "arm_warmers" },
  // "Birkenstock Arizona Soft Footbed" is the sandal.
  { pattern: /\b(?:insoles?|footbeds?|inner soles?)$/i, kind: (t) => (/footbeds?$/i.test(t) && !/\b(insole|sidas|superfeet|currex)\b/i.test(t) ? null : "insoles") },
  { pattern: /\b(?:shoe ?)?laces(?: \d{2,3} ?cm)?$/i, kind: "laces" },
  { pattern: /\b\d{2,3} ?ml\b.*\bshoe\b|\bshoes? (?:deodori[sz]ers?|cleaning brush)$/i, kind: "shoe_care" },
  { pattern: /\b(?:shoe (?:care|cleaner|polish|cream|deodorant)|leather care set|sneaker cleaner|waterproofing)$/i, kind: "shoe_care" },
  { pattern: /\bumbrellas?$/i, kind: "umbrella" },
  { pattern: /\bponchos?$/i, kind: ponchoKind },
  { pattern: /\b(?:garmin|polar|suunto|coros|wahoo|apple watch|fitbit|casio)\b.*\b(?:straps?|bands?|bracelets?)$/i, kind: "watch_strap" },
  { pattern: /\bwatch (?:straps?|bands?)$/i, kind: "watch_strap" },
  { pattern: /\b(?:bow ?ties?|ties?)$/i, kind: "tie" },
  { pattern: /\bcufflinks$/i, kind: "cufflinks" },
  { pattern: /\b(?:bracelets?|bangles?|anklets?)$/i, kind: "bracelet" },
  { pattern: /\b(?:necklaces?|chokers?)$/i, kind: "necklace" },
  { pattern: /\b(?:earrings?|ear ?cuffs?)$/i, kind: "earrings" },
  { pattern: /\b(?:charms?|pendants?)$/i, kind: "pendant" },
  { pattern: /\bpins?$/i, kind: NOT_FASHION },
  { pattern: /(?<!\b(?:o|d|key|seal|spacer|lock|swim|gym|nose|teething|retaining|locking|wedding)[- ]?)\brings?$/i, kind: "ring" },
  { pattern: /\b(?:suitcases?|luggage|trolleys?)$/i, kind: (t) => (/\bgolf\b/i.test(t) ? NOT_FASHION : "suitcase") },
  { pattern: /\b(?:dry|stuff|compression) ?(?:sacks?|bags?)$/i, kind: "pack_sack" },
  { pattern: /\b(?:gym ?sacks?|slings?|briefcases?|messengers?|weekenders?|shoppers?|clutch(?:es)?|tas)$/i, kind: "bag" },
  { pattern: /\b(?:roll ?tops?|day ?packs?|travel packs?|cinch packs?)$/i, kind: "backpack" },
  { pattern: /\b(?:bikinis?(?: tops?| bottoms?)?|swimsuits?|swimming suits?)$/i, kind: "swimsuit" },
  { pattern: /\b(?:swim(?:ming)? (?:shorts|trunks|briefs?|boxers?)|board ?shorts|jammers?)$/i, kind: "swim_trunks" },
  { pattern: /\bbase ?layer (?:pants|tights|leggings|shorts|bottoms?)$/i, kind: "base_layer_bottom" },
  { pattern: /\bbase ?layers?$/i, kind: "base_layer_top" },
  { pattern: /\b(?:bras?|bralettes?)$/i, kind: "sport_bra" },
  { pattern: /\b(?:neck ?warmers?|neck gaiters?|neck tubes?|balaclavas?)$/i, kind: "ski_mask" },
  { pattern: /\b(?:waist|hip|belt|bum) ?(?:bags?|packs?)$/i, kind: "waist_bag" },
  { pattern: /\bgaiters?$/i, kind: "gaiters" },
  { pattern: /\b(?:backpacks?|rucksacks?)$/i, kind: "backpack" },
  { pattern: /\b(?:bags?|totes?|crossbody|handbags?|duffels?|duffles?|holdalls?)$/i, kind: "bag" },
  { pattern: /\bflip[- ]?flops?$/i, kind: "flip_flops" },
  { pattern: /\b(?:sandals?|slides)$/i, kind: "sandals" },
  { pattern: /\b(?:slippers?|clogs?)$/i, kind: "slippers" },
  { pattern: /\b(?:ballerinas?|ballet flats?)$/i, kind: "ballerinas" },
  { pattern: /\bespadrilles?$/i, kind: "espadrilles" },
  { pattern: /\b(?:pumps|high heels?)$/i, kind: "pumps" },
  { pattern: /\b(?:loafers?|moccasins?|boat shoes|brogues?)$/i, kind: "halbschuhe" },
  { pattern: /\b(?:booties|wellies|wellingtons?)$/i, kind: "boots" },
  { pattern: /\btrail(?: running)? shoes$/i, kind: "trail_shoes" },
  { pattern: /\brunning shoes$/i, kind: "running_shoes" },
  { pattern: /\bhiking (?:shoes|boots)$/i, kind: "hiking_boots" },
  { pattern: /\b(?:trainers|sneakers|shoes)$/i, kind: "sneakers" },
  { pattern: /\bboots$/i, kind: "boots" },
  { pattern: /\b(?:t-?shirts?|tees?|polos?|tank tops?|singlets?|tops?)$/i, kind: "tshirt" },
  { pattern: /\bjerseys?$/i, kind: (t) => (BIKE_RE.test(t) ? "bike_jersey" : "tshirt") },
  { pattern: /\b(?:shirts?|overshirts?|blouses?)$/i, kind: "hemd" },
  { pattern: /\b(?:hood(?:y|ies?)|sweatshirts?|sweaters?|jumpers?|cardigans?|pullovers?|fleeces?|midlayers?|crew ?necks?|(?:half|quarter|full)[- ]zips?|1\/[24] zips?|pully|french terry crew)$/i, kind: "pullover" },
  { pattern: /\b(?:long|short)[- ]?sleeves?$/i, kind: "tshirt" },
  { pattern: /\b(?:jackets?|parkas?|anoraks?|windbreakers?)$/i, kind: jacketKind },
  { pattern: /\b(?:rain)?coats?$/i, kind: coatKind },
  { pattern: /\b(?:vests?|gilets?)$/i, kind: "vest" },
  { pattern: /\bbib (?:shorts|tights|pants)$/i, kind: "bike_pants" },
  { pattern: /\b(?:boxers?(?: shorts| briefs?)?|briefs?|slips|panties|thongs?|underwear|trunks)$/i, kind: "underwear" },
  { pattern: /\bshorts$/i, kind: shortsKind },
  { pattern: /\b(?:leggings?|tights)$/i, kind: "trousers" },
  { pattern: /\b(?:pants|trousers|joggers|jeans|chinos)$/i, kind: pantsKindEn },
  { pattern: /\bsocks$/i, kind: "sport_socks" },
  { pattern: /(?:gloves?|mittens?|mitts)$/i, kind: "gloves" },
  { pattern: /\bmittens?\b/i, kind: "gloves" },
  { pattern: /\bsunglasses$/i, kind: "sunglasses" },
  { pattern: /\b(?:caps?|ballcaps?|truckers?)$/i, kind: "cap" },
  { pattern: /\bvisors?$/i, kind: (t) => (/\b(helmet|replacement|spare|shield)\b/i.test(t) ? NOT_FASHION : "cap") },
  { pattern: /\b(?:bandanas?|handkerchiefs?)$/i, kind: "scarf" },
  { pattern: /\bwristbands?$/i, kind: (t) => (/\b(vulkan|floky|bauerfeind|support|tension)\b/i.test(t) ? NOT_FASHION : "wristband") },
  { pattern: /\bleather\b.*\bbuckle$/i, kind: "belt" },
  { pattern: /\bbeanies?$/i, kind: "beanie" },
  { pattern: /\b(?:hats?|berets?|(?<!folding )bucket)$/i, kind: "hat" },
  { pattern: /\bscar(?:f|ves)$/i, kind: "scarf" },
  { pattern: /\bheadbands?$/i, kind: "headband" },
  { pattern: /\b(?:dress(?:es)?|skirts?|skorts?)$/i, kind: "dress" },
  { pattern: /\btrisuits?$/i, kind: "bike_jersey" },
  { pattern: /\b(?:overshoes|shoe covers?)$/i, kind: "gaiters" },
  // Trouser belts only: running / hydration / support belts are gear without a leaf here.
  {
    pattern: /\bbelts?$/i,
    kind: (t) => (/\b(running|hydration|waist|garter|weight|lifting|tool|wading|compression|support|lumbar|race|number)\b/i.test(t) ? null : "belt"),
  },
  // One-piece / nightwear / sets: no dedicated leaf here, keep the generic clothing leaf (never Shorts / Sneakers).
  { pattern: /\b(?:body|bodysuits?|rompers?|peleles?|pyjamas?|pajamas?|jumpsuits?|tracksuits?|overalls?|rash ?guards?|leotards?|blazers?|waistcoats?|(?:short|long)[- ]sleeve sets?)$/i, kind: "apparel" },
];

/**
 * German titles (11teamsports, sportfits: "Nike Park 20 Regenjacke Kids Rot F657 - XS(122-128)") carry the noun as a
 * compound in the middle. Read only when no French or English noun was found: they all went out as sneakers.
 */
const DE_RULES: NerRule[] = [
  { pattern: /\b(?:fahrrad|velo|rad|ski|mtb|reit|kletter)helme?\b/i, kind: NOT_FASHION },
  { pattern: /\b(?:knie|ellbogen|schienbein)(?:schoner|schützer|bandage)n?\b/i, kind: NOT_FASHION },
  { pattern: /[a-zäöü-]*(?:hausschuhe?|hüttenschuhe?)\b/i, kind: "slippers" },
  { pattern: /[a-zäöü-]*(?:trail(?:lauf|running)?-?schuhe?)\b/i, kind: "trail_shoes" },
  { pattern: /[a-zäöü-]*(?:lauf|neutral|stabilitäts|wettkampf)-?schuhe?\b/i, kind: "running_shoes" },
  { pattern: /[a-zäöü-]*(?:wander|trekking|berg)-?(?:schuhe?|stiefel)\b/i, kind: "hiking_boots" },
  { pattern: /[a-zäöü-]*fu(?:ss|ß)ballschuhe?\b/i, kind: "football_boots" },
  { pattern: /(?<!hand)schuhe?\b/i, kind: "sneakers" },
  { pattern: /[a-zäöü-]*stiefel(?:etten?)?\b/i, kind: "boots" },
  { pattern: /\bsneaker\b/i, kind: "sneakers" },
  { pattern: /\b(?:sandalen?|pantoletten?|badelatschen|badeschlappen)\b/i, kind: (t) => (/\bclogs?\b/i.test(t) ? "slippers" : "sandals") },
  { pattern: /\bzehentrenner\b/i, kind: "flip_flops" },
  { pattern: /[a-zäöü-]*einlegesohlen?\b/i, kind: "insoles" },
  { pattern: /\bschnürsenkel\b/i, kind: "laces" },
  { pattern: /\b(?:arm|bein|knie)linge?\b/i, kind: "arm_warmers" },
  { pattern: /[a-zäöü-]*rucksack\b/i, kind: "backpack" },
  { pattern: /\bfahrradbrillen?\b/i, kind: "sunglasses" },
  { pattern: /[a-zäöü-]*(?:kappen?|schirmmützen?|basecaps?)\b/i, kind: "cap" },
  { pattern: /\bsonnenbrillen?\b/i, kind: "sunglasses" },
  { pattern: /[a-zäöü-]*(?:badeslip|badeboxer)\b/i, kind: "swim_trunks" },
  { pattern: /[a-zäöü-]*bikini\b/i, kind: "swimsuit" },
  { pattern: /[a-zäöü-]*(?:pulli|rolli|hoodie|longsleeve)\b/i, kind: (t) => (/longsleeve/i.test(t) ? "tshirt" : "pullover") },
  { pattern: /[a-zäöü-]*lauftights?\b/i, kind: "trousers" },
  { pattern: /[a-zäöü-]*laufshorts?\b/i, kind: "shorts" },
  { pattern: /[a-zäöü-]*trikots?\b/i, kind: "tshirt" },
  { pattern: /\b(?:sport-?)?bhs?\b/i, kind: "sport_bra" },
  { pattern: /[a-zäöü-]*(?:regen|hardshell)jacken?\b/i, kind: "rain_jacket" },
  // Not "ski_jacket" / "ski_pants": those leaves are off the list agreed with Galaxus, the product would leave the feed.
  { pattern: /[a-zäöü-]*(?:ski[a-zäöü]*|winter|daunen|stepp|isolations?|padded)jacken?\b/i, kind: "winter_jacket" },
  { pattern: /[a-zäöü-]*(?:fleece|sweat|kapuzen|trainings|strick|präsentations|freizeit)jacken?\b/i, kind: "pullover" },
  { pattern: /[a-zäöü-]*lauf(?:wind)?jacken?\b/i, kind: "running_jacket" },
  { pattern: /[a-zäöü-]*jacken?\b/i, kind: "outdoor_jacket" },
  { pattern: /[a-zäöü-]*(?:pullover|sweatshirts?|sweater|hoody)\b/i, kind: "pullover" },
  { pattern: /[a-zäöü-]*funktions-?shirts?\b/i, kind: "functional_shirt" },
  { pattern: /[a-zäöü-]*(?:polo|trainings|lauf|sleeve|langarm|kurzarm|kletter|zip|t-?)-?shirts?\b/i, kind: "tshirt" },
  { pattern: /[a-zäöü-]*(?:stutzen(?:strumpf)?|socken?|strümpfe)\b/i, kind: "sport_socks" },
  { pattern: /[a-zäöü-]*(?:trainings|jogging|sweat|polyester)hosen?\b/i, kind: "trousers" },
  { pattern: /[a-zäöü-]*(?:trainings|torwart|sport|lauf|beach)-?shorts?\b/i, kind: "shorts" },
  { pattern: /[a-zäöü-]*(?:trainingstop|ziptop|tracktop)\b/i, kind: "pullover" },
  { pattern: /[a-zäöü-]*(?:unterzieh|funktionsunter)-?shirts?\b/i, kind: "base_layer_top" },
  { pattern: /[a-zäöü-]*(?:wintermantel|steppmantel|daunenmantel)\b/i, kind: "winter_jacket" },
  { pattern: /\b(?:power|function|compression|elemental|long)? ?tights?\b(?= (?:kids|damen|herren|kurz|lang))/i, kind: "trousers" },
  { pattern: /[a-zäöü-]*(?:badehosen?|badeshorts?)\b/i, kind: "swim_trunks" },
  { pattern: /[a-zäöü-]*badeanz(?:ug|üge)/i, kind: "swimsuit" },
  { pattern: /[a-zäöü-]*(?:unterhosen?|boxershorts?)\b/i, kind: "underwear" },
  { pattern: /[a-zäöü-]*(?:kurze hosen?|shorts)\b/i, kind: "shorts" },
  { pattern: /[a-zäöü-]*hosen?\b/i, kind: "outdoor_pants" },
  { pattern: /[a-zäöü-]*(?:anz(?:ug|üge)|overalls?|strampler)\b/i, kind: "apparel" },
  { pattern: /[a-zäöü-]*handschuhe?\b/i, kind: "gloves" },
  { pattern: /[a-zäöü-]*mützen?\b/i, kind: "beanie" },
  { pattern: /[a-zäöü-]*stirnb(?:and|änder)\b/i, kind: "headband" },
  { pattern: /[a-zäöü-]*(?:blusen?|hemden?|hemd)\b/i, kind: "hemd" },
  { pattern: /[a-zäöü-]*(?:kleider|kleid|röcke|tennisrock|faltenrock)\b/i, kind: "dress" },
  { pattern: /[a-zäöü-]*westen?\b/i, kind: "vest" },
];

/** The rule whose noun ends first; on a tie the order above decides ("Regenjacke" before "Jacke"). */
function germanKind(title: string): GalaxusProductKind | null {
  if (/strumpfhose/i.test(title)) return "hosiery";
  let best: { end: number; rule: NerRule } | null = null;
  for (const rule of DE_RULES) {
    const m = rule.pattern.exec(title);
    if (m && (!best || m.index + m[0].length < best.end)) best = { end: m.index + m[0].length, rule };
  }
  if (!best) return null;
  return typeof best.rule.kind === "function" ? best.rule.kind(title) : best.rule.kind;
}

/** "… socks 3 pairs", "… boxers 3units", "… T-shirt (2 pack)": pack-size suffix after the noun. */
const TAIL_COUNT_RE = /\s+(?:\(?\d+\s?(?:units?|pairs?|pcs|pieces?|pack)\)?|\d+-pack)\s*$/i;

function tailKind(body: string): GalaxusProductKind | null {
  const text = body.replace(TAIL_COUNT_RE, "").trim();
  for (const rule of EN_TAIL_RULES) {
    if (rule.pattern.test(text)) return typeof rule.kind === "function" ? rule.kind(text) : rule.kind;
  }
  return null;
}

/** Earliest NER_RULES noun in the text. */
function leadingNoun(text: string): { at: number; kind: GalaxusProductKind | null } | null {
  let best: { at: number; rule: NerRule } | null = null;
  for (const rule of NER_RULES) {
    const at = firstMatchAt(rule.pattern, text);
    if (at < 0) continue;
    if (!best || at < best.at) best = { at, rule };
  }
  if (!best) return null;
  return { at: best.at, kind: typeof best.rule.kind === "function" ? best.rule.kind(text) : best.rule.kind };
}

/**
 * French titles lead with the product noun ("Maillot Manches Courtes …"): the earliest noun wins.
 * English titles lead with the brand and end with the noun: the trailing noun wins (EN_TAIL_RULES).
 * A title that opens with a known noun and not with its brand is treated as French.
 * Null when nothing matches.
 */
export function classifyNerGalaxusKind(input: { title?: string | null; brand?: string | null }): GalaxusProductKind | null {
  const title = String(input.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) return null;
  const brand = String(input.brand ?? "").replace(/\s+/g, " ").trim();
  // Jibbitz clip into Crocs: charms and pins that are not jewellery, with no Galaxus type of their own.
  if (/^jibbitz$/i.test(brand)) return NOT_FASHION;
  const brandFirst = brand.length > 1 && title.toLowerCase().startsWith(`${brand.toLowerCase()} `);
  if (!brandFirst) {
    const lead = leadingNoun(title);
    if (lead && lead.at === 0) return lead.kind;
    return tailKind(title) ?? lead?.kind ?? germanKind(title);
  }
  // "Polo ralph lauren … trainers": the brand itself is not the product noun, read the rest first.
  const body = title.slice(brand.length).trim();
  return tailKind(body) ?? leadingNoun(body)?.kind ?? leadingNoun(title)?.kind ?? germanKind(body);
}

/** Hand sizes ("7", "8.5") from glove makers read as US shoe sizes. */
const GLOVE_BRANDS = new Set(["reusch", "roeckl", "roeckl sports", "ziener", "kinetixx", "level", "zanier", "hestra", "snowlife", "gordini"]);

/** Their "39-42" is a pair of socks. */
const SOCK_BRANDS = new Set([
  "falke", "burlington", "cep", "lenz", "icebreaker", "feetures", "injinji", "uyn", "odlo", "stance", "x-socks", "sigvaris", "lorpen",
  "bauerfeind", "darn tough", "smartwool", "devold", "devold of norway", "happy socks", "wrightsock", "sidas", "compressport", "ortovox",
]);

/**
 * Makers with no pair of shoes among our 1.54 M NER articles (file of 29.12.2026): "MAUL Sport Rennsteig XT" in 48 or
 * "Maier Sports Pleso" in 52 are clothes, not a shoe size.
 */
const CLOTHES_ONLY_BRANDS = new Set([
  "maul sport", "schöffel", "maier sports", "athlecia", "pinewood", "löffler", "chillaz", "nikkie", "sportalm", "maloja", "odlo", "du/er",
  "edwin", "levi's", "obey", "nn.07", "rafiki", "holebrook", "devold", "devold of norway", "endurance", "icebreaker", "jeanne baret",
  "ein schöner fleck erde", "bogner fire + ice", "mini a ture", "protective", "patagonia", "kalas", "santini", "rukka", "carhartt wip",
  "fjällräven", "bergans", "erima", "ziener", "sunflair", "goldbergh", "super.natural", "engelbert strauss", "falke", "craghoppers",
]);

const CAP_BRANDS = new Set(["new era", "47", "'47", "47 brand", "'47 brand", "mitchell & ness", "goorin bros", "goorin bros."]);

/** Accessories in one size whose title goes on after the noun: "Palm Angels Logo Knit Scarf Black/ Off White". */
const ONE_SIZE_NOUNS: Array<[RegExp, GalaxusProductKind]> = [
  [/\b(?:pannier|closure|holder|cover|protector|bottle|bouteille|natation|reservoir|bladder|canister|cooler|box|jug|mug|pot|stove|tent|tente)\b/i, NOT_FASHION],
  [/\bbalaclavas?\b/i, "ski_mask"],
  [/\b(?:hip|waist|bum) ?packs?\b/i, "waist_bag"],
  [/\b(?:gym ?sacks?|slings?|shoppers?|totes?|crossbody)\b/i, "bag"],
  [/\b(?:truckers?|strapbacks?|snapbacks?|\d panel|caps?)\b/i, "cap"],
  [/\bbeanies?\b/i, "beanie"],
  [/\b(?:scar(?:f|ves)|bandanas?)\b/i, "scarf"],
  [/\b(?<!running |hydration |chest |race )belts?\b(?! (?:tape|pouch))/i, "belt"],
];

/**
 * One size, no noun at all: what the maker sells that way ("Barts Witzia", "Fjällräven Räven 28", "D.Franklin Bahamas").
 * Read on the titles of 30.12.2026, after the names of nerGearCategories.ts.
 */
const NECK_WORDS = /\b(?:tubes?|tubular|halsw\S*rmer|neck ?warmers?|schlauch\w*|schal|neck|collar|multy|multicol|multifunktionstuch|col|gait[eo]rs?|cowl|sturmhaube|balaclava|hood|tour de cou|bandana|reversible)\b/i;
const EAR_WORDS = /\b(?:ear ?(?:muffs?|warmers?|band)|head ?bands?|hair ?bands?|stirnband|mini bands|z-band)\b/i;
const CAP_WORDS = /\b(?:ball ?caps?|dad ?caps?|caps?|strapback|visors?|adj|adjustable|trucker|snapback|baseball)\b/i;
const HAT_WORDS = /\b(?:booney|bucket|sun ?hat|bob|fedora|cachalot)\b/i;
const BAG_WORDS = /\b(?:bags?|totes?|totebag|totepack|reporter|shoulder|weekender|bandolera|bolso|messenger|satchel|sling|carrier|pocket|holster|moonbag|moon bag|schuhtasche|werkzeugtasche|backpac|gear box|fuse box|briefcase|duffel|barrel|haulpack|camera cube|day office)\b/i;
const PACK_WORDS = /\b(?:\w*packs?|pak.?r|k[åa]nken|re-k[åa]nken|foldsack|rucksack|knapsack|mochila|rolltop|daypack|superbreak|singi|ulv[öo]|skule|vardag|r[äa]ven|big student|cool student|black hole|borealis|jester|hot shot|vault)\b/i;
const HAT_BRANDS = new Set([
  "barts", "maloja", "goldbergh", "eisbär", "ziener", "löffler", "kari traa", "daehlie", "odlo", "super.natural", "holebrook", "level", "stöhr", "capu",
  "sportalm", "bogner", "bogner fire + ice", "hunter", "roeckl", "reusch", "chillouts", "seeberger", "coal", "kangol", "pinewood", "dare2b", "cmp", "rossignol",
  "helly hansen", "ortovox", "dynafit", "mons royale", "smartwool", "icebreaker", "sätila", "sweet protection", "norrona", "burton", "phenix",
]);
const PACK_BRANDS = new Set([
  "fjällräven", "tatonka", "jack wolfskin", "ternua", "gregory", "evoc", "haglöfs", "thule", "eastpak", "tasmanian tiger", "atomic", "deuter", "jansport",
  "ergobag", "satch", "the north face", "picture", "côte&ciel", "millet", "mammut", "salomon", "ortlieb", "camelbak", "lowe alpine", "vaude", "osprey", "dakine",
  "kipling", "berghaus", "columbia", "black diamond", "ferrino", "lafuma", "cabaia", "sandqvist", "herschel", "patagonia", "under armour", "nike", "adidas",
]);
const SHADES_BRANDS = new Set(["d.franklin", "goodr", "messyweekend", "chpo brand", "chpo", "hawkers", "bolle", "cébé", "julbo", "komono", "izipizi", "le specs", "sungod", "spektrum"]);
const WATCH_BRANDS = new Set(["casio", "timex", "swatch", "g-shock", "nixon", "fossil", "festina", "lotus"]);

function oneSizeKindByMaker(title: string, brand: string): GalaxusProductKind | null {
  const name = title.toLowerCase().startsWith(brand) ? title.slice(brand.length) : title;
  if (/\bwrist ?bands?\b|\bwrist band\b/i.test(name)) return "wristband";
  if (/\btrolleys?\b/i.test(name)) return "suitcase";
  if (EAR_WORDS.test(name)) return "headband";
  if (/\b(?:suspenders|hosenträger|bretelles)\b/i.test(name)) return "belt";
  if (PACK_WORDS.test(name) && !/\b(?:kits?|protections?|sets?|cubes?|sleeves?|covers?|units?)\b/i.test(name)) return "backpack";
  if (CAP_WORDS.test(name)) return "cap";
  if (HAT_WORDS.test(name)) return "hat";
  if (BAG_WORDS.test(name)) return "bag";
  if (NECK_WORDS.test(name)) return "ski_mask";
  if (/\b(?:bufanda|schal)\b/i.test(name)) return "scarf";
  if (/^\s*(?:bracelets?|ringe?)\b|\bring\b/i.test(name)) return /\bring\b/i.test(name) ? "ring" : "watch_strap";
  if (SHADES_BRANDS.has(brand)) return "sunglasses";
  if (WATCH_BRANDS.has(brand)) return "watch";
  if (brand === "côte&ciel" || (brand === "haglöfs" && /\btight\b/i.test(name))) return "backpack"; // "Haglöfs Tight Large" is a daypack
  // "Skuta 15", "Citro 30 RC", "Backland 22+": a volume in litres.
  if (PACK_BRANDS.has(brand) && /\b(?:[4-9]|[1-9]\d)(?:\+\d*)?(?: ?l)?(?: (?:rc|small|medium|large|w|sl|[sml](?:\/[sml])?|\d[.]\d))*$/i.test(name.replace(/\/(?:Medium|Large)/gi, ""))) return "backpack";
  if (HAT_BRANDS.has(brand)) return "beanie";
  return null;
}

const ONE_SIZE_RE = /^(?:O\/?S|ONE ?SIZE|UN|ONE|UNI(?:QUE|SIZE)?|T\.?U\.?|KS|1 ?SZ)$/i;
const LENS_SIZE_RE = /(?:\/CAT ?\d|^CAT ?\d|POLARI[SZ]ED|MIRROR)/i;
const OPTICAL_SIZE_RE = /^(?:\d{2,3}\/\d{2}MM|[+-]\d(?:[.,]\d+)?)$/i;
const LITRES_RE = /^\d{1,3}(?:[.,]\d)?L$/i;
const WAIST_ONLY_RE = /^W\d{2}$/i;
const WAIST_LENGTH_RE = /^(?:W?(\d{2})W?[ /x]?L?(\d{2})L?|(\d) (\d)\/(\d{2}))$/i;
const GARMENT_ONLY_SIZE_RE =
  /^(?:(?:\d?X{0,4}[SL]|M)(?:[-/](?:\d?X{0,4}[SL]|M))?(?:REGULAR|LONG|SHORT|TALL|\+)?(?: ?\([^)]*\))?|\d{2,3}\/(?:\d?X{0,4}[SL]|M)|(?:\d?X{0,4}[SL]|M)\/\d{2}(?:\(.*\))?|\d{2}-\d{2}CM(?:\(.*\))?|\d{2}(?:REGULAR|LONG|SHORT)|(?:GIRLS|BOYS|ENFANTS?|KIDS?|Y)(?:\d?X{0,4}[SL]|M)|(?:\d?X{0,4}[SL]|M)\/\d{2}-\d{2}|(?:\d{2,3}\/)?\d{1,2}(?:-\d{1,2})?(?:YRS?|YEARS|ANS|JAHRE)|SMALL|MEDIUM|LARGE|\d{1,2}-\d{1,2}Y|\d{2,3}(?:\/\d{2,3})?CL|[CDL]\d{2,3}|\d{2,3}[A-H])$/i;
const NUMBER_SIZE_RE =
  /^(?:(?:EU|FR|UK|US|K)\s?)?(\d{1,2}(?:[.,]\d+)?)(?:\s?(?:[12]\/[23]|[⅓⅔½]))?\s?(?:FR|K|C|Y|M|W|D|B|N|X?W|[24]?E{1,4}|WIDE(?:FIT)?|MEDIUM|NARROW|REGULAR)?$/i;
const NUMBER_RANGE_RE = /^(?:[XSML]{1,3}\/)?\D{0,3}(\d{2})(?:[.,]\d|\d?\/\d)?[-/](\d{2})(?:[.,]\d|\d?\/\d)?\D{0,3}$/;

/** True when nobody can wear it on a foot: one size, litres, lens colours, frame widths. */
export function isNerSizeNeverAShoe(sizeRaw?: string | null): boolean {
  const size = String(sizeRaw ?? "").replace(/\s+/g, " ").trim();
  return ONE_SIZE_RE.test(size) || LITRES_RE.test(size) || LENS_SIZE_RE.test(size) || OPTICAL_SIZE_RE.test(size);
}

/** Sizes a shop writes its own way, each read on real titles of 30.12.2026. */
function kindBySizeWriting(size: string, title: string, brand: string): GalaxusProductKind | null {
  // "WIDE41" (Shimano), "W43WIDE" (Merrell), "462/3(12)" (Hoka 46 2/3), "38Y": worn on a foot.
  if (/^WIDE ?\d{2}(?:[.,]\d)?$|^W\d{2}WIDE$|^\d{2}[12]\/3(?:\(\d{1,2}(?:[.,]5)?\))?$|^(?:1[6-9]|[2-4]\d)(?:[.,]5)?Y$/i.test(size)) return "sneakers";
  if (/^X{0,2}[SML]\d{2}(?:[.,]\d)?(?:\+|-\d{2})$/i.test(size) && SOCK_BRANDS.has(brand)) return "sport_socks"; // Injinji "XL47.5+"
  if (/^X{0,2}[SML]\d{3}-\d{3}$/i.test(size)) return /\btights?\b/i.test(title) ? "trousers" : "apparel"; // Nike children "S128-137"
  if (/^[4-6] [02468]\/[4-6][02468]$/.test(size) && CLOTHES_ONLY_BRANDS.has(brand)) return "apparel"; // Löffler "5 4/56"
  if (/^W\d{2}(?: ?L\d{2}|REGULAR|SHORT|LONG|TALL)$/i.test(size)) return "trousers"; // "W48L32", "W40REGULAR"
  if (/^\d{1,2}(?:TLL|SHT|REG)$/i.test(size)) return "trousers"; // Carhartt women: "16TLL"
  if (/^\d{1,2}(?:REGULAR|SHORT|LONG|TALL)$/i.test(size)) return "outdoor_pants"; // Craghoppers "40SHORT", Carhartt "12REGULAR": waist and leg
  if (brand === "victoria" && /\b(?:gorr[ao]|balaclava)\b/i.test(title)) return /balaclava/i.test(title) ? "ski_mask" : /gorra/i.test(title) ? "cap" : "beanie"; // "D58": head, cm
  if (/\bponchos?\b/i.test(title) && GARMENT_ONLY_SIZE_RE.test(size)) return /^(?:dkny|redgreen)$/.test(brand) ? "apparel" : "rain_jacket";
  if (/\bbalaclava\b/i.test(title) || (/\bmask\b/i.test(title) && /^(?:ziener|uyn|montura)$/.test(brand))) return "ski_mask";
  if (brand === "pinewood" && /^[CD]\d{2,3}$/i.test(size)) return "outdoor_pants"; // Pinewood "C52", "D100"
  if (/^\d{2,3}[A-H]$/i.test(size)) return "sport_bra"; // Odlo "90B"
  if (brand === "barts" && /^(?:4[5-9]|5\d|6[0-2])(?:-\d{2})?$/.test(size)) return /clava/i.test(title) ? "ski_mask" : "beanie"; // round the head, cm
  if (/^\d\((?:[2-4]\d)-(?:[2-5]\d)\)$/.test(size) || /^\d{2}-\d{2}W\d$|^CALF\d$/i.test(size)) return "sport_socks"; // "3(39-42)", "43-46W3"
  if (/\btights?\b/i.test(title) && !/^(?:3\d|4\d)$/.test(size) && !ONE_SIZE_RE.test(size)) return "trousers";
  if (brand === "cep" && /^(?:I{1,3}|IV|VI?|\d{2}-\d{2}CM\w*)$/i.test(size)) return /\bsleeves?\b/i.test(title) ? "arm_warmers" : "sport_socks";
  if (brand === "birkenstock" && /\bEU ?\d{2}\b/i.test(title)) return "sandals";
  if (/^\d{1,2}\*?\(\d{3}\)$/.test(size)) return "apparel"; // "12(152)": body height
  if (/^(?:\d{2}\/\dX|[1-6]X|S\d{2}|\d{1,2}(?:\/\d{1,2})?Y|\d{1,2}T|\d{1,2} ?ANN[ÉE]ES?)$/i.test(size)) return "apparel"; // "54/2X", "1X", "S40", "3/4Y", "5T"
  if (/^Y(?:XS|SM|MD|LG|XL)$/i.test(size)) return "apparel"; // Under Armour children: "YMD"
  if (/^(?:XS|S|M|L|XL)\d{2}[A-H]$/i.test(size)) return "bikini"; // "L40C"
  if (/^\d{2}MM$/i.test(size) && /\bring\b/i.test(title)) return "ring";
  if (/^KXL$/i.test(size) && /\bsleeve\b/i.test(title)) return "sport_socks"; // adidas "Team Sleeve 23": football socks without a foot
  // "5 6/58" and "4 4/50" are a baby's height; "3 9/42" is 39/42: three sizes in one are socks. "3 3/34" stays a shoe.
  const span = /^([1-9]) (\d)\/(\d{2})$/.exec(size);
  if (span) {
    const [from, to] = [Number(`${span[1]}${span[2]}`), Number(span[3])];
    if (from >= 44 && to >= 50 && to > from) return "apparel";
    if (from >= 36 && to - from >= 2 && to > 38) return "sport_socks";
  }
  if (/^\d (?:\d\/\d{2})$/.test(size) && /\b(?:raggsock\w*|bromm[öo]|sundborn)\b/i.test(title)) return "sport_socks";
  if (/\bearmuffs?|wrist gaiters?\b/i.test(title)) return /wrist/i.test(title) ? "gloves" : "headband";
  return null;
}

/**
 * What a NER article is when neither its title nor our keywords say it. It used to be "sneakers" for all of them: on
 * 29.12.2026 some 21,000 one-size articles (water bottles, bike racks, wallets, jewellery) left as shoes.
 * Only a size worn on a foot makes a shoe; "unknown" takes its
 * category from nerGearCategories.ts.
 */
export function nerKindFromSize(input: { title?: string | null; brand?: string | null; sizeRaw?: string | null }): GalaxusProductKind {
  const size = String(input.sizeRaw ?? "").replace(/\s+/g, " ").trim();
  if (!size) return "sneakers"; // the caller does not know the size
  const brand = String(input.brand ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const title = String(input.title ?? "");

  // Glasses, phone cases, helmets… carry a name of their own (nerGearCategories.ts), whatever the size field says.
  const gear = nerGearCategoryPath({ title, brand }) !== null;
  if (LITRES_RE.test(size) && !gear) return "backpack";
  if (LENS_SIZE_RE.test(size)) return "sunglasses";
  if (ONE_SIZE_RE.test(size)) {
    if (/\b(prizm|photochromic|polari[sz]ed)\b/i.test(title) || brand === "bliz" || brand === "vuarnet") return "sunglasses";
    if (CAP_BRANDS.has(brand)) return "cap";
    if (/\bponcho\b/i.test(brand)) return "rain_jacket";
    const named = ONE_SIZE_NOUNS.find(([re]) => re.test(title));
    if (named) return named[1];
    if (brand === "oakley") return "sunglasses";
    if (brand === "osprey" && /\b(?:sleeve|cube|cover|liner|pouch|organi[sz]er|set)\b/i.test(title)) return "bag";
    if (brand === "osprey" && /\b(?:kit|tuyau|hose)\b/i.test(title)) return "unknown";
    if (brand === "osprey" || /\bdaypack\b/i.test(title)) return "backpack";
    // "Basil Portland (25 l)": only bags pass the clothing filter with a volume in the title.
    if (/\b\d{1,3}(?:[.,]\d)? ?l\b/i.test(title)) return "bag";
  }
  if (isNerSizeNeverAShoe(size)) return gear ? "unknown" : (oneSizeKindByMaker(title, brand) ?? "unknown");
  const bySize = kindBySizeWriting(size, title, brand);
  if (bySize) return bySize;
  if (/\b\d{1,3} ?den\b/i.test(title)) return "hosiery";
  // "S/M(30-38,5)", "L/XL(39-47)": letters followed by a shoe range are socks.
  const lettersWithRange = /^[\dXSML/-]+\((\d{2})(?:[.,]\d)?-(\d{2})(?:[.,]\d)?\)$/i.exec(size);
  if (lettersWithRange && Number(lettersWithRange[1]) < 46 && Number(lettersWithRange[2]) <= 52 && /\b(sleeves?|socks?|stutzen|crew|quarter|no[- ]show)\b/i.test(title)) {
    return "sport_socks";
  }

  const range = NUMBER_RANGE_RE.exec(size);
  if (range && SOCK_BRANDS.has(brand)) return "sport_socks";
  const waist = WAIST_LENGTH_RE.exec(size);
  if (waist) {
    const w = Number(waist[1] ?? `${waist[3]}${waist[4]}`);
    const l = Number(waist[2] ?? waist[5]);
    // "3 7/38" is the shop's broken "37/38": a double shoe size. "3 3/32" is waist 33, length 32.
    if (w >= 24 && w <= 46 && l >= 26 && l <= 38 && !(l - w === 1 && !CLOTHES_ONLY_BRANDS.has(brand))) return "trousers";
  }
  if (WAIST_ONLY_RE.test(size)) return "trousers";
  // "Kask Protone Icon", "Bauerfeind Sports Knee Support" come in M too: the name goes first.
  if (GARMENT_ONLY_SIZE_RE.test(size) && gear && isNerGearInGarmentSize({ title, brand })) return "unknown";
  if (GARMENT_ONLY_SIZE_RE.test(size)) return brand === "osprey" ? "backpack" : "apparel";

  const number = NUMBER_SIZE_RE.exec(size);
  if (number) {
    const n = Number(number[1]!.replace(",", "."));
    if (GLOVE_BRANDS.has(brand) && n <= 13) return "gloves";
    if (n >= 52 || CLOTHES_ONLY_BRANDS.has(brand)) return "apparel";
    return "sneakers";
  }
  if (range && Number(range[1]) >= 16 && Number(range[2]) <= 50) return CLOTHES_ONLY_BRANDS.has(brand) ? "sport_socks" : "sneakers";
  if (/^\d{2,3}(?:[-/]\d{2,3})?(?: ?CM)?$/i.test(size)) return "apparel";
  // "3 7/38", "3 8⅔"…: digits a shoe shop wrote its own way.
  return /^\d/.test(size) && !CLOTHES_ONLY_BRANDS.has(brand) && /^[\d\s.,/⅓⅔½-]+$/.test(size) ? "sneakers" : "unknown";
}
