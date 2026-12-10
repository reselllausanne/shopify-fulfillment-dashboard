/**
 * Model family and product kind, derived from the feed title only.
 *
 * About 90% of sales are models that never sold before, so the labeler can only use
 * attributes known before a product has history. The title is the one attribute every
 * offer carries (KickDB's product-kind field is empty).
 *
 * Ported 1:1 from the validation study (scratch `family.cjs` / `kind.cjs`, 2026-12-10):
 * the bucket rule and its simulated split were computed with exactly these strings.
 * Change a rule here only together with its test.
 */

export type ProductKind =
  | "football boots"
  | "apparel/accessories"
  | "boots (UGG etc.)"
  | "slides/clogs"
  | "running/performance"
  | "basketball perf"
  | "lifestyle sneakers";

/** Kinds that count as sneakers for the optional PUSH marker. */
export const SNEAKER_KINDS: readonly ProductKind[] = [
  "lifestyle sneakers",
  "running/performance",
  "basketball perf",
];

const GENDER_RE =
  /\((women'?s|men'?s|gs|ps|td|kids|kinder|damen|herren|männer|für damen|für herren|für männer|unisex|infants?|toddler|baby|youth)\)/gi;

/** Title without the ", <size>" suffix, gender tags and trademark signs. */
export function cleanTitle(title: string | null | undefined): string {
  let t = String(title ?? "").replace(/,\s*[^,]*$/, "");
  t = t
    .replace(GENDER_RE, " ")
    .replace(/[–-]?\s*\(?für (herren|damen|männer|frauen|kinder)\)?/gi, " ")
    .replace(/\b(femme|homme|enfant)s?\b/gi, " ")
    .replace(/[™®]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t;
}

/** The size part of a feed title ("Nike Dunk Low Panda, 42.5" -> "42.5"). */
export function sizeFromTitle(title: string | null | undefined): string {
  return (String(title ?? "").match(/,\s*([^,]*)$/) ?? [])[1] ?? "";
}

function cap(s: string): string {
  return String(s)
    .split(" ")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(" ");
}

function apparel(word: string): string {
  const w = word.toLowerCase();
  if (/hoodie|kapuzen|pullover|sweatshirt|crewneck|cardigan/.test(w)) return "hoodie/sweat";
  if (/tee|t-shirt|polo|tank/.test(w)) return "tee";
  if (/short/.test(w)) return "shorts";
  if (/pant|hose|jogging/.test(w)) return "pants";
  if (/jack/.test(w)) return "jacket";
  return w;
}

function apparelOf(text: string): string {
  const m = String(text).match(
    /\b(t-shirt|tee|polo|tank|shorts|sweatpants|jogginghose|pants|hose|hoodie|kapuzenpullover|sweatshirt|crewneck|pullover|cardigan|jacket|jacke|puffer|cap|hat|beanie|socks|boxer\w*|bag|backpack|wallet|keychain|figure|skateboard)\b/i
  );
  return m ? apparel(m[1]) : "other";
}

type FamilyRule = [RegExp, (m: RegExpMatchArray, cleaned: string) => string];

const RULES: FamilyRule[] = [
  // Jordan
  [/\b(?:air )?jordan 1\b.*?\b(low|mid|high)\b/i, (m) => "Jordan 1 " + cap(m[1])],
  [/\b(?:air )?jordan 1\b/i, () => "Jordan 1 High"],
  [
    /\b(?:air )?jordan (\d{1,2})\b(?:.*?\b(low)\b)?/i,
    (m) => "Jordan " + m[1] + (m[2] && ["11", "3", "4", "5", "6", "12", "13"].includes(m[1]) ? " Low" : ""),
  ],
  [
    /\bjordan (spizike|max aura|stadium 90|mvp|luka|tatum|zion|why not|jumpman|flight|true flight|delta|series|nu retro|legacy 312)/i,
    (m) => "Jordan " + cap(m[1]),
  ],
  // Nike lifestyle
  [/\bsb dunk (low|high|mid)\b/i, (m) => "SB Dunk " + cap(m[1])],
  [/\bdunk (low|high|mid)\b/i, (m) => "Dunk " + cap(m[1])],
  [/\bair force 1\b.*?\b(low|mid|high)\b/i, (m) => "Air Force 1 " + cap(m[1])],
  [/\bair force 1\b/i, () => "Air Force 1 Low"],
  [
    /\bair max (plus|90|95|97|1|270|720|dn8?|dn|tl|tn|2090|2017|2015|180|200|scorpion|pulse|portal|sndr|torch|penny|uptempo|terrascape|ltd|excee|sc|90 futura|systm|muse|98|93|zero|bw|axis|ap|correlate|invigor|vapormax)\b/i,
    (m) => "Air Max " + cap(m[1]),
  ],
  [/\bair vapormax\b/i, () => "Air VaporMax"],
  [/\bshox (tl|r4|nz|ride|z|mr4)\b/i, (m) => "Shox " + m[1].toUpperCase()],
  [/\b(?:zoom )?vomero (5|plus|premium|18|17|16|roam)\b/i, (m) => "Vomero " + cap(m[1])],
  [/\bp-6000\b/i, () => "P-6000"],
  [/\bv2k\b/i, () => "V2K Run"],
  [/\bcortez\b/i, () => "Cortez"],
  [/\bblazer (mid|low)\b/i, (m) => "Blazer " + cap(m[1])],
  [/\bair more uptempo\b|\bair more money\b/i, () => "Air More"],
  [/\bair huarache\b|\bhuarache\b/i, () => "Air Huarache"],
  [/\bair presto\b/i, () => "Air Presto"],
  [/\bmind 00\d\b/i, () => "Nike Mind"],
  [/\bcalm (slide|mule)\b/i, () => "Calm Slide"],
  [
    /\b(pegasus|zoom fly|alphafly|vaporfly|invincible|structure|vomero|free (?:rn|run|metcon)|metcon)\b/i,
    (m) => "Nike " + cap(m[1]),
  ],
  [
    /\b(ja \d|sabrina \d|lebron \w+|kd \d+|kobe \d+|giannis \w+|book \d|g\.?t\.? (?:cut|jump|hustle) \d?|a'one|hyperko|kyrie \d)\b/i,
    (m) => "Nike Basketball " + cap(m[1].split(" ")[0]),
  ],
  [
    /\b(mercurial|phantom|tiempo|superfly|vapor \d+|hypervenom|total 90|premier)\b/i,
    (m) => "Nike Football " + cap(m[1].split(" ")[0]),
  ],
  [/\b(predator|f50|copa|x crazyfast|x speedportal|nemeziz)\b/i, (m) => "adidas Football " + cap(m[1])],
  [/\bvapor edge|\balpha menace|\bforce savage|\bvapor untouchable/i, () => "Nike US Football"],
  [/\bacg\b/i, () => "Nike ACG"],
  [/\btech fleece\b/i, () => "Nike Tech Fleece"],
  [/\bnocta\b/i, () => "Nike NOCTA"],
  // adidas
  [/\bsamba (og|xlg|lt|decon|jane|millennium|classic|adv|indoor)\b/i, (m) => "Samba " + m[1].toUpperCase()],
  [/\bsamba\b/i, () => "Samba (other)"],
  [/\bgazelle (indoor|bold|og)\b/i, (m) => "Gazelle " + cap(m[1])],
  [/\bgazelle\b/i, () => "Gazelle"],
  [/\bhandball spezial\b/i, () => "Handball Spezial"],
  [/\bcampus (00s|80s)\b/i, (m) => "Campus " + m[1]],
  [/\bcampus\b/i, () => "Campus"],
  [/\bsl 72\b/i, () => "SL 72"],
  [/\btaekwondo\b/i, () => "Taekwondo"],
  [
    /\byeezy (boost 350|350|boost 700|700|slide|foam|500|450|380|boost 380|qntm|knit|bsktbl|desert|950|nsltd)\b/i,
    (m) => "Yeezy " + cap(m[1].replace("boost ", "")),
  ],
  [/\byeezy\b/i, () => "Yeezy (other)"],
  [/\bultra ?boost\b/i, () => "Ultraboost"],
  [/\bnmd\b/i, () => "NMD"],
  [/\bstan smith\b/i, () => "Stan Smith"],
  [/\bsuperstar\b/i, () => "Superstar"],
  [/\bforum\b/i, () => "Forum"],
  [/\b(adizero|adios|evo sl)\b/i, () => "adidas Adizero"],
  [/\bzx \d+/i, () => "adidas ZX"],
  [
    /\b(bw army|country og|tennis hu|xlg runner|spezial|munchen|wales bonner|sl 76|adimatic|tokyo|japan|stan|response cl|ozweego|retropy|torsion|adilette)\b/i,
    (m) => "adidas " + cap(m[1]),
  ],
  // New Balance
  [
    /\bnew balance (?:fresh foam .*?|fuelcell .*?)?(\d{3,4}[a-z0-9]*)\b/i,
    (m) => "NB " + m[1].toUpperCase().replace(/V\d+$/, ""),
  ],
  [/\bnew balance\b/i, () => "NB (other)"],
  // ASICS / Onitsuka / Salomon / Hoka / On / Saucony / Mihara
  [
    /\bgel[- ]?(kayano|1130|nyc|lyte|quantum|nimbus|venture|sonoma|1090|kahana|9|ds trainer|cumulus|contend|terrain|nunobiki|preleus|resolution|k1011|trabuco|fujitrabuco|1000|ptg|exalt)\b/i,
    (m) => "ASICS Gel-" + cap(m[1]),
  ],
  [/\b(superblast|novablast|metaspeed|gt-2160|gt-2000|ex89|japan s)\b/i, (m) => "ASICS " + cap(m[1])],
  [/\bmexico 66\b/i, () => "Onitsuka Mexico 66"],
  [/\bonitsuka\b/i, () => "Onitsuka (other)"],
  [/\bxt-?6\b/i, () => "Salomon XT-6"],
  [/\bxt-?4\b/i, () => "Salomon XT-4"],
  [/\bacs pro\b/i, () => "Salomon ACS Pro"],
  [/\bsalomon\b/i, () => "Salomon (other)"],
  [
    /\b(hoka|hoka one one)\b.*?\b(clifton|bondi|mafate|speedgoat|tor ultra|ora|transport|skyline|mach|challenger|arahi|stinson|kawana|anacapa|elevon|rocket|cielo|solimar|gaviota|hopara)\b/i,
    (m) => "Hoka " + cap(m[2]),
  ],
  [/\bhoka\b/i, () => "Hoka (other)"],
  [/\bon (?:running )?(cloud\w*|the roger|roger)/i, (m) => "On " + cap(m[1])],
  [
    /\bproGrid omni|\bsaucony\b.*?\b(shadow 6000|jazz|progrid|grid|omni|triumph|endorphin|kinvara|ride|guide|hurricane|azura|matrix|cohesion|courageous|peregrine)/i,
    (m) => "Saucony " + cap(m[1] || "ProGrid"),
  ],
  [/\bmaison mihara|\bmihara\b/i, () => "Maison Mihara"],
  // UGG
  [
    /\bugg\b.*?\b(classic ultra mini|ultra mini|classic mini|classic short|classic tall|tasman|tazz|lowmel|neumel|disquette|fluff|cozetta|goldenstar|funkette|adirondack|coquette|scuffette|bailey|classic clear)/i,
    (m) => "UGG " + cap(m[1]),
  ],
  [/\bugg\b/i, () => "UGG (other)"],
  // Apparel brands by item type
  [/\b(essentials|fear of god)\b/i, (_m, t) => "FOG Essentials " + apparelOf(t)],
  [/\bsupreme\b.*?\bhanes\b/i, () => "Supreme Hanes"],
  [/\bsupreme\b.*?\b(box logo|bogo)\b/i, () => "Supreme Box Logo"],
  [/\bsupreme\b/i, (_m, t) => "Supreme " + apparelOf(t)],
  [/\b(bape|a bathing ape)\b/i, (_m, t) => "BAPE " + apparelOf(t)],
  [/\btravis scott\b/i, (_m, t) => "Travis Scott " + apparelOf(t)],
  [/\balo\b/i, (_m, t) => "Alo " + apparelOf(t)],
  [/\b(stussy|stüssy)\b/i, (_m, t) => "Stussy " + apparelOf(t)],
  [/\b(corteiz|crtz)\b/i, (_m, t) => "Corteiz " + apparelOf(t)],
  [/\b(sp5der|spider worldwide)\b/i, (_m, t) => "Sp5der " + apparelOf(t)],
  [
    /\b(denim tears|broken planet|hellstar|chrome hearts|palace|kith|gallery dept|represent|trapstar|moncler|canada goose|the north face|arc'teryx|stone island|carhartt|off-white|essentials)\b/i,
    (m, t) => cap(m[1]) + " " + apparelOf(t),
  ],
  [/\blego\b/i, () => "LEGO"],
];

/**
 * Model family from the title, e.g. "Jordan 4", "Dunk Low", "Samba OG",
 * "FOG Essentials hoodie/sweat". Titles no rule covers fall back to
 * "<Brand> <two words>" with a trailing " *" so the fallback share stays visible.
 */
export function modelFamily(title: string | null | undefined, brand?: string | null): string {
  const t = cleanTitle(title);
  for (const [re, build] of RULES) {
    const m = t.match(re);
    if (m) return build(m, t);
  }
  const b = String(brand ?? "").toLowerCase();
  let words = t.split(" ");
  if (b && words[0] && words[0].toLowerCase() === b.split(" ")[0]) words = words.slice(b.split(" ").length);
  words = words.filter((w) => !/^(x|retro|og|sp|se|qs|prm|premium|nrg|the|by|and|&)$/i.test(w));
  return (cap(b || words[0] || "?") + " " + words.slice(0, 2).join(" ")).trim() + " *";
}

export function isFallbackFamily(family: string): boolean {
  return family.endsWith(" *");
}

/**
 * Product kind from family + title. `customLabel0` is the feed category
 * (sneakers / vetements / collectibles / in_store ...): "vetements" means apparel.
 * KickDB's kind field is empty, so this is the only kind signal.
 */
export function productKind(input: {
  title: string | null | undefined;
  family: string;
  customLabel0?: string | null;
}): ProductKind {
  const f = input.family || "";
  const t = String(input.title ?? "").toLowerCase();
  const ft = f + " " + t;
  if (/football|predator|f50|mercurial|phantom|tiempo|copa|\b(fg|sg|ag|tf|mg)\b|fg\/mg|sg-pro/i.test(ft)) {
    return "football boots";
  }
  if (
    (input.customLabel0 ?? "") === "vetements" ||
    /\b(tee|t-shirt|hoodie|sweat|shorts|pants|jacket|crewneck|pullover|jogginghose|kapuzen|hose|socks|socke|boxer|cap|beanie|hat|bag|backpack)\b/i.test(t) ||
    /FOG|Supreme|BAPE|Alo|Stussy|Travis Scott (tee|hoodie|other)|Tech Fleece|NOCTA/i.test(f)
  ) {
    return "apparel/accessories";
  }
  if (/^UGG|boot\b|stiefel|\bbottes?\b/i.test(ft)) return "boots (UGG etc.)";
  if (/slide|clog|mule|sandal|adilette|calm slide|nike mind|foam (rnnr|runner)|yeezy slide|yeezy foam/i.test(ft)) {
    return "slides/clogs";
  }
  if (
    /pegasus|vomero|zoom fly|alphafly|vaporfly|invincible|structure|adizero|ultraboost|gel-kayano 3\d|gel-nimbus|novablast|superblast|metaspeed|hoka|on cloud|saucony (triumph|endorphin|kinvara|ride|guide)|fresh foam|fuelcell|trail|running|laufschuh/i.test(ft) &&
    !/vomero 5|kayano 14|gel-1130|gel-nyc/i.test(ft)
  ) {
    return "running/performance";
  }
  if (/basketball|lebron|kd |kobe|giannis|sabrina|ja \d|hyperko|a'one|book \d|g\.t\./i.test(ft)) {
    return "basketball perf";
  }
  return "lifestyle sneakers";
}
