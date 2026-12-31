/**
 * Turns a StockX colourway ("Core Black/Cloud White/Gum") into the `color`
 * value Google expects: plain colour names, main colour first, 3 at most,
 * separated by "/", in the language of the feed ("Noir/Blanc/Marron").
 *
 * "Multicolour" is not a colour for Google, so it is never sent.
 * Words are matched whole ("titanium" is not "tan", "infrared" is not "red").
 * A real colour word wins over a decorative one: "Sand White" is white.
 */

export type FeedColorLanguage = "fr" | "de" | "en";

type BaseColor =
  | "black" | "white" | "offwhite" | "grey" | "silver" | "blue" | "navy" | "lightblue" | "turquoise"
  | "red" | "burgundy" | "pink" | "orange" | "yellow" | "gold" | "green" | "olive" | "purple"
  | "brown" | "beige";

const NAMES: Record<FeedColorLanguage, Record<BaseColor, string>> = {
  fr: {
    black: "Noir", white: "Blanc", offwhite: "Blanc cassé", grey: "Gris", silver: "Argenté",
    blue: "Bleu", navy: "Bleu marine", lightblue: "Bleu clair", turquoise: "Turquoise",
    red: "Rouge", burgundy: "Bordeaux", pink: "Rose", orange: "Orange", yellow: "Jaune", gold: "Doré",
    green: "Vert", olive: "Vert olive", purple: "Violet", brown: "Marron", beige: "Beige",
  },
  de: {
    black: "Schwarz", white: "Weiß", offwhite: "Cremeweiß", grey: "Grau", silver: "Silber",
    blue: "Blau", navy: "Marineblau", lightblue: "Hellblau", turquoise: "Türkis",
    red: "Rot", burgundy: "Bordeaux", pink: "Rosa", orange: "Orange", yellow: "Gelb", gold: "Gold",
    green: "Grün", olive: "Olivgrün", purple: "Lila", brown: "Braun", beige: "Beige",
  },
  en: {
    black: "Black", white: "White", offwhite: "Off-white", grey: "Grey", silver: "Silver",
    blue: "Blue", navy: "Navy", lightblue: "Light blue", turquoise: "Turquoise",
    red: "Red", burgundy: "Burgundy", pink: "Pink", orange: "Orange", yellow: "Yellow", gold: "Gold",
    green: "Green", olive: "Olive", purple: "Purple", brown: "Brown", beige: "Beige",
  },
};

/** Read first, on the whole part: names whose colour is not the one of their words. */
const PHRASES: ReadonlyArray<[RegExp, BaseColor]> = [
  [/\b(off|cream|ivory|chalk|bone|vintage|sail|coconut|milk) ?white\b/, "offwhite"],
  [/\borewood( brown| brn)?\b/, "beige"],
  [/\brose gold\b/, "gold"],
  [/\b(university|varsity|team|bold|solar|bright|collegiate|laser|club|tour|speed) gold\b/, "yellow"],
  [/\b(light|baby|sky|ice|pale|powder|glacier|barely|celestine) blue\b|\bblue (tint|glow|ice|whisper)\b|\bpsychic blue\b/, "lightblue"],
  [/\b(navy|midnight|obsidian|dark|deep|college|collegiate) (blue|navy)\b|\bmidnight navy\b/, "navy"],
  [/\bcargo khaki\b|\bnight cargo\b|\barmy( green)?\b/, "olive"],
  [/\bwhite (gold|silver)\b/, "silver"],
  [/\b(sea|sel) salt\b|\bsea ?salt\b/, "offwhite"],
  [/\bphoton dust\b|\bcastle ?rock\b|\brain ?cloud\b/, "grey"],
  [/\bblack cat\b/, "black"],
  [/\bdel sol\b/, "yellow"],
];

/** Plain colour words. All those found in one part are kept, in order. */
const BASE_WORDS: Record<string, BaseColor> = {};
/** Decorative names, used only when a part holds no plain colour word. */
const FANCY_WORDS: Record<string, BaseColor> = {};

function add(target: Record<string, BaseColor>, color: BaseColor, words: string) {
  for (const word of words.split(" ")) target[word] = color;
}

add(BASE_WORDS, "black", "black blk noir schwarz negro nero");
add(BASE_WORDS, "white", "white wht blanc weiss bianco blanco");
add(BASE_WORDS, "grey", "grey gray gris grau greyish grigio");
add(BASE_WORDS, "silver", "silver argent silvery");
add(BASE_WORDS, "blue", "blue bleu blau azul royal");
add(BASE_WORDS, "navy", "navy marine");
add(BASE_WORDS, "turquoise", "turquoise teal aqua");
add(BASE_WORDS, "red", "red rouge rot crimson scarlet infrared");
add(BASE_WORDS, "burgundy", "burgundy bordeaux maroon");
add(BASE_WORDS, "pink", "pink rosa fuchsia magenta");
add(BASE_WORDS, "orange", "orange");
add(BASE_WORDS, "yellow", "yellow jaune gelb");
add(BASE_WORDS, "gold", "gold golden");
add(BASE_WORDS, "green", "green vert gruen");
add(BASE_WORDS, "olive", "olive");
add(BASE_WORDS, "purple", "purple violet lila");
add(BASE_WORDS, "brown", "brown marron braun");
add(BASE_WORDS, "beige", "beige");

add(FANCY_WORDS, "black", "ebony onyx jet caviar raven blackout stealth inkwell nightlife ironclad nori");
add(FANCY_WORDS, "white", "snow igloo polar iceberg permafrost calcium blizzard");
add(FANCY_WORDS, "offwhite", "sail cream ivory egret phantom chalk coconut milk alabaster marshmallow vanilla pearl angora muslin alumina powder oatmeal moonbeam moon bleached swan cotton eggnog eggshell steam pristine jasmine tofu oatmilk cashmere undyed macadamia lily ceramic");
add(FANCY_WORDS, "grey", "anthracite platinum smoke smokey carbon iron cement slate fog shadow ash ashen graphite charcoal pewter thunder granite steel wolf concrete onix stucco asphalt gunmetal titanium nimbus basalt flint rock castlerock raincloud storm magnet mist haze cinder aluminum aluminium alloy silt pebble eclipse lunar metal quarry tin gravel gunsmoke moonrock metropolis gull heron ridgerock monument lead cobblestone shark falcon newsprint drizzle beluga pumice wolfgrey greige grout tarmac atmosphere marblehead");
add(FANCY_WORDS, "silver", "chrome metallic metalic reflective reflect reflection");
add(FANCY_WORDS, "blue", "cobalt indigo sapphire denim ocean lapis photo racer aegean pacific azure ultramarine cyan atlantic aquatone chambray cerulean blueberry bluebird marina bluemazing hydrangeas stillwater niagara lagoon soar");
add(FANCY_WORDS, "navy", "obsidian midnight ink night peacoat armory shipyard anchor petrol blues");
add(FANCY_WORDS, "lightblue", "sky glacier arctic");
add(FANCY_WORDS, "turquoise", "tourmaline baltic aquamarine seafoam aquarius");
add(FANCY_WORDS, "red", "ruby chile cherry lava flame ember picante habanero siren fire cardinal garnet tomato vermillion vermilion cinnabar poppy cayenne lychee paprika redstone fireberry carmine");
add(FANCY_WORDS, "burgundy", "wine beetroot oxblood merlot cabernet beaujolais beet auburn bordo");
add(FANCY_WORDS, "pink", "rose coral blush guava salmon peony hibiscus pinksicle raspberry strawberry flamingo watermelon punch bubblegum melon cerise camellia rosewood morganite doll dragonfruit ballet");
add(FANCY_WORDS, "orange", "mango mandarin tangerine apricot rust peach papaya monarch copper amber sunset starfish kumquat clementine persimmon marmalade pumpkin cantaloupe carrot");
add(FANCY_WORDS, "yellow", "volt lemon maize citron sulfur limelight amarillo mustard curry citrus canary pollen sun saffron banana honey opti taxi lemonade honeycomb honeydew sundial yuzu primrose lightning mimosa sunflower");
add(FANCY_WORDS, "gold", "brass champagne");
add(FANCY_WORDS, "green", "lime mint jade spruce pine malachite cactus sage fir forest moss jungle apple leaf olivine pistachio seaweed fern gorge cucumber avocado clover emerald thyme evergreen ivy eucalyptus chlorophyll celery matcha juniper kelp oregano aloe peppermint menta myrtle alligator woodland tea seagrass seedling jalapeno slime lichen basil hedge meadow");
add(FANCY_WORDS, "olive", "cargo camo sequoia");
add(FANCY_WORDS, "purple", "lilac lavender plum grape concord mauve amethyst orchid berry raisin wisteria iris eggplant aubergine thistle ube hydrangea fig hyacinth lavendula lupine viotech heliotrope");
add(FANCY_WORDS, "brown", "gum chocolate cacao mocha chestnut wheat bronze coffee cave earth sepia tan taupe mink oak walnut espresso cinnamon hazelnut mahogany baroque fossil cognac caramel clay cocoa mocca mesa cedar russet pecan camel tobacco hickory java bark maple coyote hazel truffle bison leopard adobe umber morel madder habana sable timber toffee praline cork walnut roast marone buckskin bronzine cannon");
add(FANCY_WORDS, "beige", "sand khaki bone stone linen desert hemp sesame flax rattan sanddrift orewood putty mushroom birch strata dune parchment oat almond sandstone cardboard driftwood canvas oyster travertine ecru natural ochre bisque turtledove turtle incense limestone fawn biscuit nude bamboo barley malt hay twine string grain sandcastle dunescape safari palomino savanna savannah stoneware timberwolf wood gobi resin talc cobble ironstone tapioca camper");

/** Only a shade: read when nothing else in the part names a colour ("Volt Ice" is yellow). */
const WEAK_WORDS: Record<string, BaseColor> = {};
add(WEAK_WORDS, "lightblue", "ice frost aura frosted halo breeze");
add(WEAK_WORDS, "grey", "haze hazy mist fog shadow dust metal static lunar pepper");
add(WEAK_WORDS, "silver", "metallic metalic reflective reflect reflection iridescent");
add(WEAK_WORDS, "offwhite", "powder salt cloud");
add(WEAK_WORDS, "brown", "gum");
for (const word of Object.keys(WEAK_WORDS)) delete FANCY_WORDS[word];

/** Brands whose name holds a colour word: removed before a title is read. */
const BRAND_COLORS = /\b(golden goose|off[ -]white|red wing|blue ribbon|black history|white mountaineering|gold toe|jordan brand)\b/g;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\boff-white\b/g, "off white");
}

function colorsOfPart(part: string): BaseColor[] {
  const text = part.replace(/[^a-z0-9]+/g, " ").trim();
  if (!text) return [];
  const phrase = PHRASES.find(([re]) => re.test(text));
  if (phrase) return [phrase[1]];
  const words = text.split(" ");
  const base = words.map((w) => BASE_WORDS[w]).filter((c): c is BaseColor => !!c);
  if (base.length) return base;
  for (const table of [FANCY_WORDS, WEAK_WORDS]) {
    for (let i = words.length - 1; i >= 0; i -= 1) if (table[words[i]]) return [table[words[i]]];
  }
  return [];
}

/** Main colours of a colourway, in order, without repeats. */
export function baseColors(colorway: string): BaseColor[] {
  const found: BaseColor[] = [];
  for (const part of normalize(colorway).split(/[/,&|+;-]/)) {
    for (const color of colorsOfPart(part)) if (!found.includes(color)) found.push(color);
  }
  return found;
}

/** Plain colour words of a product name, for products whose colourway says nothing. */
export function titleColors(title: string): BaseColor[] {
  const text = normalize(title.toLowerCase().replace(BRAND_COLORS, " ")).replace(/\([^)]*\)/g, " ");
  const found: BaseColor[] = [];
  for (const word of text.split(/[^a-z0-9]+/)) {
    const color = BASE_WORDS[word];
    if (color && !found.includes(color)) found.push(color);
  }
  return found;
}

/** Google `color` value, or null when neither the colourway nor the name gives a known colour. */
export function feedColor(
  colorway: string | null | undefined,
  language: FeedColorLanguage,
  title?: string | null
): string | null {
  let colors = colorway ? baseColors(colorway) : [];
  if (!colors.length && title) colors = titleColors(title);
  colors = colors.slice(0, 3);
  return colors.length ? colors.map((c) => NAMES[language][c]).join("/") : null;
}
