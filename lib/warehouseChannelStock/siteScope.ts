import { kindOf } from "./createMissingPlan";

/**
 * Théo, 2026-12-23: the website sells fashion (shoes, clothing, socks, bags, caps…) and the collectibles it already
 * carries (trading cards, LEGO, squishies, figures). Warehouse stock outside that — electronics, cables, lamps,
 * earphones, bike parts, board games, puzzles, dice — gets no page on the site; Galaxus still sells all of it
 * (lib/warehouseCatalog, decision of the same night).
 *
 * The gate is an allowlist after a denylist: a name nobody can place is not fashion, so it stays off the site.
 */

/** Whole words, accents included (\b alone misses « écouteurs », « écharpes »). */
const words = (alternatives: string) => new RegExp(`(?<![\\p{L}\\d])(?:${alternatives})(?![\\p{L}\\d])`, "u");

export type SiteScope = { ok: true; why: string } | { ok: false; why: string };

const OFF_SITE: Array<[RegExp, string]> = [
  [words(String.raw`c[aâ]bles?|kabel|displayport|hdmi|usb|chargeurs?|charger|ladeger[aä]te?|adaptateurs?|adapters?|lampes?|lamp|ampoules?|gl[uü]hbirnen?|leuchtmittel|batteries|battery|akkus?|funkmodul|rauchmelder|d[eé]tecteurs? de fum[eé]e|routers?|ventilateurs?`), "électronique"],
  [words(String.raw`headphones?|earbuds?|earphones?|[eé]couteurs|kopfh[oö]rer|casque audio|enceintes?|speakers?|lautsprecher|airpods`), "audio"],
  [words(String.raw`plaquettes?|brake ?pads?|bremsbel[aä]ge?|disc ?stop|freins?|pi[eè]ces? d[eé]tach[eé]es?|ersatzteile?|pneus?|reifen|chambres? [aà] air|outils?|werkzeug|schrauben?`), "pièces / outillage"],
  [words(String.raw`board ?games?|jeux? de soci[eé]t[eé]|brettspiele?|puzzles?|dice|w[uü]rfel|card sleeves|game sleeves|deck sleeves|prot[eè]ge-cartes|kartenh[uü]llen|miniatures?|wargames?|tabletop|star wars:? legion|\d{3,4} (?:bitar|teile|pi[eè]ces)`), "jeux de société / puzzles"],
];

const OFF_SITE_BRANDS = /^(ei electronics|luxula|noname|happy plugs|bbb|bbb cycling|sas maillon|chessex|arcane tinmen|atomic mass games|lookout games|ravensburger|asmodee|kosmos)\b/i;

const COLLECTIBLES = words(String.raw`pok[eé]mon|yu-?gi-?oh|one piece card|magic:? the gathering|lorcana|topps|panini|trading cards?|booster|lego|needoh|nee doh|squish(y|ies)?|fidget|labubu|pop ?mart|funko|kaws|be@?rbrick|figures?|figurines?|plush|peluches?|sonny angel|smiski|jellycat`);

const ACCESSORIES = words(String.raw`bags?|sacs?|backpacks?|sac [aà] dos|rucksack|tote|wallets?|portefeuilles?|belts?|ceintures?|caps?|casquettes?|beanies?|bonnets?|m[uü]tzen?|hats?|chapeaux?|scarf|scarves|[eé]charpes?|gloves|gants|sunglasses|lunettes|watch(es)?|montres?|keychains?|porte-cl[eé]s|jewelry|bijoux?|necklaces?|colliers?|bracelets?|rings?|bagues?|socks?|chaussettes`);

const FASHION_BRANDS = /^(nike|jordan|adidas|new balance|asics|puma|hoka|salomon|reebok|onitsuka tiger|converse|vans|saucony|mizuno|on running|on|dr\.? martens|timberland|ugg|birkenstock|crocs|yeezy|supreme|bape|a bathing ape|fear of god|essentials|fear of god essentials|st[uü]ssy|corteiz|palace|the north face|arc'?teryx|moncler|stone island|carhartt|carhartt wip|denim tears|off-white|kith|aim[eé] leon dore|sp5der|hellstar|chrome hearts|gallery dept|represent|trapstar|nike sb|golden goose|alo|alo yoga|lululemon|ralph lauren|polo ralph lauren|lacoste|human made)\b/i;

export function siteScope(input: { name: string; brand?: string | null; enrichName?: string | null; productType?: string | null; sizeLabel?: string | null }): SiteScope {
  const brand = String(input.brand ?? "").trim();
  const text = `${input.name ?? ""} ${input.enrichName ?? ""} ${brand}`.toLowerCase();
  for (const [re, why] of OFF_SITE) if (re.test(text)) return { ok: false, why };
  if (OFF_SITE_BRANDS.test(brand)) return { ok: false, why: `marque hors mode (${brand})` };
  const type = String(input.productType ?? "").toLowerCase();
  if (type === "sneakers" || type === "streetwear") return { ok: true, why: type };
  if (COLLECTIBLES.test(text)) return { ok: true, why: "objet de collection" };
  if (ACCESSORIES.test(text)) return { ok: true, why: "accessoire de mode" };
  const kind = kindOf({ name: `${input.name ?? ""} ${input.enrichName ?? ""}`, brand: brand || null, sizeLabel: input.sizeLabel ?? null });
  if (kind === "shoes" || kind === "apparel" || kind === "socks" || kind === "cards") return { ok: true, why: kind };
  if (FASHION_BRANDS.test(brand)) return { ok: true, why: `marque de mode (${brand})` };
  return { ok: false, why: "pas de la mode ni un objet de collection" };
}
