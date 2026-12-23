/**
 * Vinted France also shows listings from sellers abroad (Italy, Germany, Spain, the Netherlands…), sent from there.
 * The search rows carry no seller country (only the listing detail does, at 0.8 credit a listing), so the title is the
 * free clue: a seller abroad writes in their own language. `foreignLanguage` names that language when the title is
 * clearly not French, and stays quiet when it is French or too short to tell ("Ugg 41", a bare brand): those stay.
 * Measured 2026-12-23 on 60 listings with their real seller country: ~45 % abroad, most with a foreign title.
 */

const LANG_WORDS: Record<string, string[]> = {
  fr: [
    "de", "du", "des", "la", "le", "les", "et", "avec", "pour", "sans", "taille", "femme", "femmes", "homme", "hommes", "fille", "garcon", "enfant",
    "noir", "noire", "noires", "blanc", "blanche", "marron", "gris", "grise", "rouge", "bleu", "bleue", "vert", "verte", "jaune", "dore", "doree",
    "sac", "veste", "manteau", "botte", "bottes", "bottine", "bottines", "chaussures", "chaussure", "pull", "robe", "jupe", "pantalon", "laine",
    "cuir", "doudoune", "neuf", "neuve", "tres", "bon", "etat", "veritable", "main", "porte", "portee", "chaud", "chaude", "longue", "haute",
    "hautes", "haut", "talon", "talons", "fourree", "fourre", "fourrure", "mocassin", "mocassins", "cuissardes", "gilet", "chemise", "paire",
    "pointure", "ceinture", "echarpe", "bonnet", "gants", "blouson", "sweat", "fermeture", "eclair", "capuche", "boucle", "petit", "petite",
    "grand", "grande", "jolie", "joli", "magnifique", "marque", "simili", "peau", "lainee", "plat", "plats", "cavaliere", "en", "long",
    "brun", "beau", "belle", "ete", "hiver", "tbe", "vendu", "prix",
  ],
  it: [
    "di", "del", "della", "dei", "con", "da", "per", "donna", "uomo", "bambina", "bambino", "taglia", "nero", "nera", "nuovo", "nuova",
    "borsa", "borsetta", "stivali", "stivale", "stivaletti", "scarpe", "giacca", "giubbotto", "cappotto", "maglione", "gonna", "pelle",
    "marrone", "bellissimi", "bellissima", "bellissimo", "vera", "tracolla", "piumino", "camoscio", "colore", "bianco", "bianca", "grigio",
    "rosso", "caldi", "caldo", "lunga", "lungo", "pelliccia", "tacco", "usato", "usata", "mai", "indossato", "indossata", "vestito", "vestiti",
    "taglie", "originale", "fatto", "nuovi", "pantaloni", "maglia", "cintura", "zaino", "occhiali", "scarponcini", "anfibi", "simile",
    "guanti", "sciarpa", "neri", "nere", "tg", "numero", "pioggia", "neve", "lungo", "lunghi", "ginocchio", "abito",
  ],
  es: [
    "mujer", "hombre", "talla", "negro", "negra", "nuevo", "nueva", "bolso", "botas", "zapatos", "chaqueta", "abrigo", "falda", "piel",
    "sudadera", "casco", "esqui", "plumas", "chaleco", "cazadora", "botines", "marron", "blanco", "blanca", "usado", "usada", "llavero",
    "colgante", "nino", "nina", "y", "muy", "estado", "cuero", "largo", "larga", "invierno", "camiseta", "pantalones", "vaqueros",
  ],
  pt: [
    "com", "mulher", "homem", "tamanho", "preto", "preta", "novo", "nova", "sapatos", "casaco", "comprido", "comprida", "saia", "camisola",
    "calcas", "mala", "couro", "senhora", "usado", "usada", "inverno", "castanho", "castanha",
  ],
  de: [
    "und", "mit", "fur", "damen", "herren", "grosse", "gr", "schwarz", "schwarze", "schwarzer", "neu", "neue", "neuer", "tasche", "stiefel",
    "schuhe", "jacke", "mantel", "rock", "leder", "wolle", "braun", "braune", "mutze", "handschuhe", "geldborse", "kinder", "liniert",
    "winterjacke", "weiss", "weisse", "grau", "graue", "echt", "echtleder", "getragen", "ungetragen", "der", "die", "das", "ein", "eine",
    "kleid", "hose", "pulli", "strickjacke", "socken", "gefuttert", "warm", "warme", "lang", "lange", "stiefeletten",
  ],
  nl: [
    "met", "voor", "dames", "heren", "maat", "zwart", "zwarte", "nieuw", "nieuwe", "tas", "laarzen", "laarsjes", "schoenen", "jas", "trui",
    "leer", "leren", "bruin", "bruine", "mt", "kleur", "botten", "winterjas", "kinderen", "meisje", "jongen", "wit", "witte", "grijs",
    "lange", "gedragen", "nooit", "maar", "een", "het", "rok", "jurk", "broek", "vest", "sjaal", "muts", "en",
  ],
  en: [
    "the", "and", "with", "for", "women", "womens", "woman", "men", "mens", "size", "black", "new", "bag", "boots", "shoes", "jacket",
    "coat", "leather", "brown", "sleeve", "crew", "neck", "white", "grey", "gray", "knit", "worn", "never", "condition", "genuine",
    "red", "blue", "green", "high", "heel", "heels", "ankle", "wool", "fur", "lined", "trousers", "skirt", "dress", "jumper", "sweater",
  ],
};

/** Endings of German and Dutch compound words ("Lammfellhandschuhe", "herentrui", "Babyschuhe"). */
const COMPOUND_ENDINGS: Array<[string, string]> = [
  ["schuhe", "de"], ["handschuhe", "de"], ["jacke", "de"], ["stiefel", "de"], ["tasche", "de"], ["mantel", "de"], ["socken", "de"],
  ["mutze", "de"], ["hose", "de"],
  ["laarzen", "nl"], ["laarsjes", "nl"], ["trui", "nl"], ["schoenen", "nl"], ["botten", "nl"], ["jasje", "nl"],
];

/** Letters that belong to one language only, before accents are stripped. */
const LETTERS: Array<[RegExp, string, number]> = [
  [/[ßäöü]/, "de", 2],
  [/[ñ¿¡]/, "es", 2],
  [/[ãõ]/, "pt", 2],
  [/[ç]|[èêâîôû]|œ/, "fr", 1],
];

/** Words found in several languages: they say nothing alone. */
const SHARED = new Set(["vintage", "jersey", "jean", "jeans", "pull", "set", "lot", "mini", "maxi", "top", "short", "t", "style", "look", "sneakers", "boots", "chic"]);

function tokens(title: string): string[] {
  return title
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function languageScores(title: string, ignore: string[] = []): Record<string, number> {
  const skip = new Set(ignore.flatMap(tokens));
  const scores: Record<string, number> = {};
  const add = (lang: string, n: number) => (scores[lang] = (scores[lang] ?? 0) + n);
  const lower = title.toLowerCase();
  for (const [re, lang, n] of LETTERS) if (re.test(lower)) add(lang, n);
  for (const tok of tokens(title)) {
    if (SHARED.has(tok) || skip.has(tok)) continue;
    let hit = false;
    for (const [lang, list] of Object.entries(LANG_WORDS)) {
      if (list.includes(tok)) {
        add(lang, 1);
        hit = true;
      }
    }
    if (hit || tok.length < 7) continue;
    for (const [end, lang] of COMPOUND_ENDINGS) {
      if (tok.endsWith(end)) {
        add(lang, 1);
        break;
      }
    }
  }
  return scores;
}

/**
 * The language of a title that is clearly not French, or null (French, or nothing to tell). `ignore` = words that are
 * no clue: the brand ("The North Face") and her own search words ("puffer", "boots").
 */
export function foreignLanguage(title: string, ignore: string[] = []): string | null {
  const scores = languageScores(title, ignore);
  const fr = scores.fr ?? 0;
  let best: string | null = null;
  let bestScore = 0;
  for (const [lang, n] of Object.entries(scores)) {
    if (lang === "fr") continue;
    if (n > bestScore) {
      best = lang;
      bestScore = n;
    }
  }
  if (!best || bestScore <= fr) return null;
  // Two French words: a French seller writing in two languages ("Leather jacket veste cuir marron").
  if (fr >= 2) return null;
  // French sellers often title branded pieces in English ("Ralph Lauren black puffer jacket"): it takes three
  // English words to be sure.
  if (best === "en" && bestScore < 3) return null;
  return best;
}
