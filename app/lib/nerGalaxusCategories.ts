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
  if (/\b(running|course)\b/i.test(title)) return "running_shoes";
  if (/\bescalade\b/i.test(title)) return "climbing_shoes";
  return "sneakers";
}

function swimKind(title: string): GalaxusProductKind {
  if (/\b(jammer|slip de bain|boxer de bain|short de bain)\b/i.test(title)) return "swim_trunks";
  return MEN_RE.test(title) ? "swim_trunks" : "swimsuit";
}

/** Order matters on ties: specific multi-word nouns before their generic head noun. */
const NER_RULES: NerRule[] = [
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
  { pattern: /\b(sous-?v[eê]tements?|cale[çc]ons?|boxers?|slips?|culottes?|strings?)\b/i, kind: "underwear" },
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
  { pattern: /\b(chaussures?|baskets?)\b/i, kind: shoeKind },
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
  { pattern: /\b(?:bikinis?(?: tops?| bottoms?)?|swimsuits?|swimming suits?)$/i, kind: "swimsuit" },
  { pattern: /\b(?:swim(?:ming)? (?:shorts|trunks|briefs?|boxers?)|board ?shorts|jammers?)$/i, kind: "swim_trunks" },
  { pattern: /\bbase ?layer (?:pants|tights|leggings|shorts|bottoms?)$/i, kind: "base_layer_bottom" },
  { pattern: /\bbase ?layers?$/i, kind: "base_layer_top" },
  { pattern: /\b(?:bras?|bralettes?)$/i, kind: "sport_bra" },
  { pattern: /\b(?:neck ?warmers?|neck gaiters?|neck tubes?|balaclavas?)$/i, kind: "ski_mask" },
  { pattern: /\b(?:waist|hip|belt|bum) ?(?:bags?|packs?)$/i, kind: "waist_bag" },
  { pattern: /\b(?:backpacks?|rucksacks?)$/i, kind: "backpack" },
  { pattern: /\b(?:bags?|totes?|crossbody|handbags?|duffels?|duffles?|holdalls?)$/i, kind: "bag" },
  { pattern: /\bflip[- ]?flops?$/i, kind: "flip_flops" },
  { pattern: /\b(?:sandals?|slides)$/i, kind: "sandals" },
  { pattern: /\b(?:slippers?|clogs?)$/i, kind: "slippers" },
  { pattern: /\btrail(?: running)? shoes$/i, kind: "trail_shoes" },
  { pattern: /\brunning shoes$/i, kind: "running_shoes" },
  { pattern: /\bhiking (?:shoes|boots)$/i, kind: "hiking_boots" },
  { pattern: /\b(?:trainers|sneakers|shoes)$/i, kind: "sneakers" },
  { pattern: /\bboots$/i, kind: "boots" },
  { pattern: /\b(?:t-?shirts?|tees?|polos?|tank tops?|singlets?|tops?)$/i, kind: "tshirt" },
  { pattern: /\bjerseys?$/i, kind: (t) => (BIKE_RE.test(t) ? "bike_jersey" : "tshirt") },
  { pattern: /\b(?:shirts?|overshirts?|blouses?)$/i, kind: "hemd" },
  { pattern: /\b(?:hood(?:y|ies?)|sweatshirts?|sweaters?|jumpers?|cardigans?|pullovers?|fleeces?)$/i, kind: "pullover" },
  { pattern: /\b(?:jackets?|parkas?|anoraks?|windbreakers?)$/i, kind: jacketKind },
  { pattern: /\b(?:rain)?coats?$/i, kind: coatKind },
  { pattern: /\b(?:vests?|gilets?)$/i, kind: "vest" },
  { pattern: /\bbib (?:shorts|tights|pants)$/i, kind: "bike_pants" },
  { pattern: /\b(?:boxers?(?: shorts| briefs?)?|briefs?|slips|panties|thongs?|underwear|trunks)$/i, kind: "underwear" },
  { pattern: /\bshorts$/i, kind: shortsKind },
  { pattern: /\b(?:leggings?|tights)$/i, kind: "trousers" },
  { pattern: /\b(?:pants|trousers|joggers|jeans|chinos)$/i, kind: pantsKindEn },
  { pattern: /\bsocks$/i, kind: "sport_socks" },
  { pattern: /\b(?:gloves?|mittens?|mitts)$/i, kind: "gloves" },
  { pattern: /\bsunglasses$/i, kind: "sunglasses" },
  { pattern: /\bcaps?$/i, kind: "cap" },
  { pattern: /\bbeanies?$/i, kind: "beanie" },
  { pattern: /\b(?:hats?|berets?)$/i, kind: "hat" },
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
  { pattern: /[a-zäöü-]*(?:polo|trainings|lauf|sleeve|langarm|kurzarm|t-?)-?shirts?\b/i, kind: "tshirt" },
  { pattern: /[a-zäöü-]*(?:stutzen(?:strumpf)?|socken?|strümpfe)\b/i, kind: "sport_socks" },
  { pattern: /[a-zäöü-]*(?:trainings|jogging|sweat|polyester)hosen?\b/i, kind: "trousers" },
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
  if (/strumpfhose/i.test(title)) return null; // tights: "Stocking size", no leaf here
  let best: { end: number; rule: NerRule } | null = null;
  for (const rule of DE_RULES) {
    const m = rule.pattern.exec(title);
    if (m && (!best || m.index + m[0].length < best.end)) best = { end: m.index + m[0].length, rule };
  }
  return best ? (best.rule.kind as GalaxusProductKind) : null;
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
