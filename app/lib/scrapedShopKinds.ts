/**
 * Galaxus category of the garments read in Companys and Tally Weijl: decided once, when the shop is read, and kept in
 * `supplierProductType` as « kind:<kind> » (the way lib/warehouseCatalog does), so the feed never guesses it again.
 *
 * Checked on 2026-12-29 against Galaxus's own type list (Producttypes.xlsx) and against what Galaxus did with 416
 * articles of the same brands: a cardigan is a « Pullover » there, a blazer or a waistcoat an « Anzug ».
 * No kind = not offered. Left out on purpose: wallets and key rings (Galaxus asked for their removal, 2026-11-10), hair
 * accessories and phone chains (outside the fashion list agreed with Galaxus).
 */
import type { GalaxusProductKind } from "@/galaxus/exports/galaxusCategoryPaths";

type Kind = GalaxusProductKind;
type Rule = [RegExp, Kind | null];

/** A word that ends with one of these nouns: « Strickkleid », « Jeansrock ». */
const noun = (nouns: string) => new RegExp(`(?:^|[^\\p{L}])[\\p{L}-]*(?:${nouns})(?![\\p{L}])`, "iu");
const word = (words: string) => new RegExp(`(?:^|[^\\p{L}])(?:${words})(?![\\p{L}])`, "iu");

/** The last noun of the text names the article (« Sweat Shorts », « Polo Pullover »); same noun, the first rule wins. */
const RULES: Rule[] = [
  // never sold on Galaxus
  [noun("haarspangen?|haarklammern?|haarclips?|haarschleifen?|haargummis?|haarreif(?:en)?|haarband|haarbänder|scrunchies?|haaraccessoires?|haarschmuck"), null],
  [noun("portemonnaies?|geldbörsen?|brieftaschen?|geldbeutel|kartenetuis?|wallets?|schlüsselring(?:e)?|schlüsselanhänger|handyketten?|brillenketten?|tassen?|gift ?card|giftcard"), null],
  [noun("fuss-?kettchen|fussketten?|zehenringe?|piercings?|haarkrallen?|haarnadeln?"), null],
  // swimwear, underwear, nightwear
  [word("bikinis?|[\\p{L}-]*bikini[\\p{L}-]*"), "bikini"],
  [noun("badeanzug|badeanzüge|swimsuits?"), "swimsuit"],
  [noun("badeshorts?|badehosen?"), "swim_trunks"],
  [word("bh-hemd|bhs?|[\\p{L}-]+-bh|bralett?e?s?|[\\p{L}-]+-bralettes?|bras?"), "bra"],
  [noun("nachthemd(?:en)?|pyjama-shirts?|pyjamas?|nachtbekleidung"), "pajama"],
  [noun("bodystockings?|bodysuits?") , "bodysuit"],
  [word("body|bodys|bodies|[\\p{L}-]+-body"), "bodysuit"],
  [noun("strumpfhosen?"), "hosiery"],
  [noun("strümpfe|socken|socks"), "socks"],
  // one-piece
  [noun("jumpsuits?|overalls?|playsuits?|einteiler|rompers?"), "jumpsuit"],
  [noun("kleid(?:er)?|dress(?:es)?"), "dress"],
  [/(?:^|[^\p{L}])(?!barock)[\p{L}-]*(?:rock|röcke|röckchen|skorts?|skirts?)(?![\p{L}])/iu, "skirt"],
  // over the top
  [noun("blazer|blazers|blazerjacken?|sakkos?|anzughosen?"), "suit"],
  [noun("westen?|gilets?|waistcoats?|vests?"), "vest"],
  [noun("cardigans?|strickjacken?|sweatjacken?|tracksuit-jacken?|trainingsanzugjacken?|trainingsjacken?|boleros?|pullunder"), "pullover"],
  [noun("regenjacken?|rainjackets?"), "rain_jacket"],
  [noun("pufferjacken?|steppjacken?|daunenjacken?|winterjacken?|parkas?"), "winter_jacket"],
  [noun("mantel|mäntel|coats?|trench"), "coat"],
  [noun("jacken?|jackets?|bomber|blousons?"), "light_jacket"],
  [noun("hoodies?|sweatshirts?|sweater|sweat|pullovers?|pullis?|strickwaren"), "pullover"],
  // legs
  [noun("shorts|bermudas?|radlerhosen?|kniehosen?"), "shorts"],
  [noun("jeans"), "jeans"],
  [noun("leggings?|hosen?|pants|trousers|joggers|chinos?|culottes?"), "trousers"],
  // tops
  [noun("blusen?|blouses?|tuniken?|tunika|tunics?"), "blouse"],
  [noun("t-?shirts?|[\\p{L}]*tops?|oberteile?|poloshirts?|polos?|tees?|camis?|bandeaus?"), "tshirt"],
  [noun("hemd(?:en)?|overshirts?"), "hemd"],
  [noun("shirts?"), "tshirt"],
  // accessories
  [noun("taschen?|bags?|shopper|clutch(?:es)?|rucksack"), "handbag"],
  [noun("sonnenbrillen?|sunglasses"), "sunglasses"],
  [noun("gürtel|belts?"), "belt"],
  [noun("handschuhen?|handschuhe|gloves"), "gloves"],
  [noun("schals?|tuch|tücher|halstücher|bandanas?|scar(?:f|ves)"), "scarf"],
  [noun("caps?|kappen?|baseballmützen?"), "cap"],
  [noun("mützen?|beanies?"), "beanie"],
  [noun("hut|hüte|hats?"), "hat"],
  [noun("kapuzen?|balaclavas?"), "ski_mask"],
  [noun("krawatten?|fliegen?"), "tie"],
  [noun("ohrr?ingen?|ohrring|creolen?|ohrstecker|ohrhänger|earrings?"), "earrings"],
  [noun("armbändern?|armband|armreif(?:e|en)?|manschettenarmband|bracelets?"), "bracelet"],
  [noun("halsketten?|ketten?|chokers?|colliers?|necklaces?"), "necklace"],
  [noun("ringe?|rings?"), "ring"],
  [noun("broschen?"), "pin"],
  // shoes
  [noun("stiefel|stiefeletten?|boots"), "boots"],
  [noun("flip ?flops?|flip-flops?"), "flip_flops"],
  [noun("sandalen?|sandals"), "sandals"],
  [noun("lederschuhe?"), "halbschuhe"],
];

/** undefined = no known noun; null = a known article we do not sell. */
function lastNoun(text: string): Kind | null | undefined {
  let best: { end: number; kind: Kind | null } | undefined;
  for (const [pattern, kind] of RULES) {
    for (const m of text.matchAll(new RegExp(pattern.source, "giu"))) {
      const end = m.index + m[0].length;
      if (!best || end > best.end) best = { end, kind };
    }
  }
  return best?.kind;
}

/** The article is named before « mit », « aus »…: « Jacke mit Kapuze » is a jacket. */
function headKind(title: string): Kind | null | undefined {
  return lastNoun(title.replace(/\s+/g, " ").trim().split(/ (?:mit|aus|im|in|ohne|für|with) /i)[0]!);
}

/** Companys names its own article groups. Used when the title says nothing (« KAevie », « Bademode »). */
const COMPANYS_GROUP: Record<string, Kind | null> = {
  Kleid: "dress", Hose: "trousers", Bluse: "blouse", Blusen: "blouse", Hemd: "hemd", Pullover: "pullover", Rock: "skirt",
  "T-shirt": "tshirt", Jeans: "jeans", Cardigan: "pullover", Blazer: "suit", Shorts: "shorts", Bermuda: "shorts",
  Kniehosen: "shorts", Mantel: "coat", Top: "tshirt", "Casual Jacke": "light_jacket", Oberbekleidung: "light_jacket",
  "Schwere Oberbekleidung": "winter_jacket", Sweatshirt: "pullover", Weste: "vest", "Warme Weste": "vest",
  "Weste oberbekleidung": "vest", Overall: "jumpsuit", Poloshirt: "tshirt", Gürtel: "belt", Tasche: "handbag", Tuch: "scarf",
  Hut: "hat", Kappe: "cap", Kapuze: "ski_mask", Sonnenbrille: "sunglasses", Handschuhe: "gloves", Tunika: "blouse",
  Leggings: "trousers", Caprihose: "trousers", Strümpfe: "socks", Strumpfhose: "hosiery", Pullunder: "pullover",
  Krawatte: "tie", Fliege: "tie", Bolero: "pullover", Regenkleidung: "rain_jacket", Stiefel: "boots", Sandalen: "sandals",
  "Bodystocking ohne Stütze": "bodysuit", "Bodystocking mit Stütze": "bodysuit", BH: "bra", Unterkleid: "dress",
  Nachtbekleidung: "pajama", "Pyjama-Shirt": "pajama", Trainingsanzugjacke: "pullover",
};

export function companysKind(p: { title: string; modelGroup: string | null; gender: string | null }): Kind | null {
  const group = p.modelGroup ?? "";
  const male = String(p.gender ?? "").toUpperCase() === "MALE";
  if (/^(Schlüsselring|Haaraccessoires|Haarschmuck|Schmuck)$/.test(group) && !/brosche/i.test(p.title)) return null;
  const titled = headKind(p.title);
  let kind = titled !== undefined ? titled : (COMPANYS_GROUP[group] ?? null);
  // « 22 THE PINSTRIPED SHIRT »: a shirt with buttons when the shop files it so.
  if (kind === "tshirt" && /\bshirt$/i.test(p.title) && !/t-?shirt$/i.test(p.title) && (group === "Hemd" || group === "Bluse")) {
    kind = COMPANYS_GROUP[group]!;
  }
  if (group === "Bademode" && kind !== "bikini" && kind !== "swimsuit") return male ? "swim_trunks" : null;
  if (group === "Schuhe" && titled === undefined) return male ? "halbschuhe" : null;
  // A man's bag is not a « Handtasche ».
  return kind === "handbag" && male ? "bag" : kind;
}

/** Tally Weijl's own article families, when the German title says nothing (« Schwarzes Oberteil Emma »). */
const TALLY_FAMILY: Record<string, Kind> = {
  SDBATS: "tshirt", SDPRTS: "tshirt", SDTESL: "tshirt", SDTETS: "tshirt", SDBASL: "tshirt", SDPRSL: "tshirt",
  SDDSDR: "dress", SDDSSK: "skirt", SDDEPA: "jeans", SDWBTR: "trousers", SDWBSH: "shorts", SDBOSH: "shorts",
};

export function tallyKind(p: { title: string; family: string | null }): Kind | null {
  // « Set aus Kreuz-Ohrringen, Halskette & Ring »: several articles, no category of its own.
  if (/^set aus .*[,&]/i.test(p.title)) return null;
  const titled = headKind(p.title);
  return titled !== undefined ? titled : (TALLY_FAMILY[p.family ?? ""] ?? lastNoun(p.title) ?? null);
}

// --------------------------------------------------------------------- sizes

const INCH_KINDS = new Set<Kind>(["jeans", "trousers", "shorts", "suit"]);
const ONE_SIZE_RE = /^(?:one ?size|one|os|onesize)$/i;

/**
 * The sizes of one article as Galaxus writes them, null when a size cannot be told apart honestly:
 *  - « 25/32 » (waist and length in inches) stays;
 *  - « 48/82 », « 34/LONG », « M/34 » are a normal size plus a leg length. Galaxus has no field for that length: the
 *    normal length (82 cm, 32 inches, « regular ») goes out under the size alone, the longer and shorter ones do not;
 *  - belts « 85/S », « M/90 CM » are their length in cm; « 7,5 » is 7.5; « ONE » is « One Size ».
 */
export function galaxusSizes(sizes: string[], kind: Kind): Map<string, string | null> {
  const parts = (s: string) => /^(\d{2}|\d?X{0,3}[SL]|M)\/(\d{2,3}|X-?LONG|LONG|SHORTS?|REGULAR)$/i.exec(s.trim());
  const split = sizes.map(parts);
  const inches =
    INCH_KINDS.has(kind) &&
    split.some((m) => m && Number(m[1]) < 32) &&
    split.every((m) => !m || !/^\d+$/.test(m[2]!) || Number(m[2]) <= 36);
  const lengths = new Set(split.map((m) => m?.[2]?.toUpperCase() ?? ""));
  const one = (raw: string): string | null => {
    const s = raw.trim().toUpperCase();
    if (!s) return null;
    if (ONE_SIZE_RE.test(s)) return "One Size";
    if (kind === "belt") return /(?:^|\/)(\d{2,3})(?: ?CM)?(?:\/|$)/.exec(s)?.[1] ?? s;
    if (/^\d+,\d$/.test(s)) return s.replace(",", ".");
    if (/^X{3,}[SL]$/.test(s)) return `${s.length - 1}X${s.slice(-1)}`;
    const m = parts(s);
    if (!m) return s;
    const [, size, length] = m as unknown as [string, string, string];
    if (/^\d+$/.test(length)) {
      if (inches) return `${size}/${length}`;
      // « 34/36 » on a jacket: two sizes in one.
      if (Number(length) === Number(size) + 2 && !INCH_KINDS.has(kind)) return `${size}/${length}`;
    }
    if (lengths.size === 1 || /^(?:82|32|REGULAR)$/.test(length)) return size;
    return null;
  };
  const out = new Map(sizes.map((s) => [s, one(s)]));
  // The plain size exists next to « 34/REGULAR »: only the plain one goes out, never two offers with the same size.
  const taken = new Set<string>();
  for (const s of [...sizes].sort((a, b) => a.length - b.length)) {
    const value = out.get(s);
    if (!value) continue;
    if (taken.has(value)) out.set(s, null);
    taken.add(value);
  }
  return out;
}
