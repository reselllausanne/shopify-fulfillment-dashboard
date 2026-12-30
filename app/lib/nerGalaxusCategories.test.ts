import { describe, expect, it } from "vitest";
import { classifyNerGalaxusKind } from "@/app/lib/nerGalaxusCategories";
import { classifyGalaxusProductKind, resolveGalaxusDescription, resolveGalaxusProductCategoryPath } from "@/galaxus/exports/productClassification";
import { buildGalaxusSizeSpecRow } from "@/galaxus/exports/sizeSpecifications";
import { galaxusAssortmentBlockReason, leavesGalaxusProductFile } from "@/galaxus/exports/assortmentPolicy";

describe("classifyNerGalaxusKind", () => {
  it.each([
    ["Maillot Manches Courtes Le Col Pro Noir Homme", "bike_jersey"],
    ["Maillot de bain Z3rod Une Pièce Vortex Nebula Femme", "swimsuit"],
    ["Jammer Nike Swim Hydrastrong Graphic Noir Homme", "swim_trunks"],
    ["Maillot de Compression Under Armour Heatgear Armour Blanc Homme", "base_layer_top"],
    ["Sous-Maillot Sans Manches Unisexe LeBram Training Blanc", "base_layer_top"],
    ["Combinaison Trifonction Orca Athlex Race Blanc/Noir Femme", "bike_jersey"],
    ["Cuissard Court Castelli Escape Noir Homme", "bike_pants"],
    ["Veste Coupe-Vent Spiuk Profit Ultralight Noir", "light_jacket"],
    ["Veste Sans Manches LeBram Training Vert Kaki", "vest"],
    ["Veste Sofstshell Millet K Absosulte Shield Vert", "outdoor_jacket"],
    ["Doudoune RAB Microlight Noir Femme", "winter_jacket"],
    ["Doudoune Sans Manches AYAQ Forno Blue Slate", "vest"],
    ["Sweat à Capuche Chrome Merino Cobra 3.0 Marron", "pullover"],
    ["Débardeurs TYR SOL MEN S AIRTEC TNK", "tshirt"],
    ["Tee-shirt ASICS Fujitrail Elite", "tshirt"],
    ["Pantalon VTT Patagonia Dirt Craft Noir", "bike_pants"],
    ["Pantalon Millet All Outdoor Xcs 200 Bleu Femme", "outdoor_pants"],
    ["Leggings INOV-8 ACTIVE 3/4 TIGHTS W", "trousers"],
    ["Paire de Chaussettes LeBram Training Bleu Marine", "sport_socks"],
    ["Paire de Gants Longs LeBram Off-Road Noir", "gloves"],
    ["Brassière Under Armour Infinity 2.0 medium support", "sport_bra"],
    ["Boxers Saxx Multi-Sport Mesh Noir Homme (Lot de 2)", "underwear"],
    ["Casquette The North Face 66 Flashdry Vert", "cap"],
    ["Bonnet Millet Chamonix Relief Vert", "beanie"],
    ["Tour de cou Wilma Mona Bleu Femme", "ski_mask"],
    ["Chaussures de Randonnée Salomon X Ultra 360 Gore-Tex", "hiking_boots"],
    ["Chaussures Trail Salomon Speedcross 6 GTX Kaki/Rose Femme", "trail_shoes"],
    ["Chaussures Running Asics GT-2000 15 Orange/Blanc Homme", "running_shoes"],
    ["Sac à dos Mako French Touch Noir", "backpack"],
    ["Lunettes Rapha Reis Noir", "sunglasses"],
    ["Paire de Couvre-Chaussures LeBram Race Blanc", "gaiters"],
  ])("%s → %s", (title, kind) => {
    expect(classifyNerGalaxusKind({ title })).toBe(kind);
  });

  it("returns null for brand/model-only shoe titles (falls back to generic rules)", () => {
    expect(classifyNerGalaxusKind({ title: "adidas Gazelle Indoor - Trace Brown" })).toBeNull();
    expect(classifyGalaxusProductKind({ title: "adidas Gazelle Indoor - Trace Brown", supplierKey: "ner", sizeRaw: "46" })).toBe(
      "sneakers"
    );
  });

  it("does not hijack other suppliers", () => {
    expect(classifyGalaxusProductKind({ title: "Maillot Manches Courtes", supplierKey: "stx" })).not.toBe("bike_jersey");
  });

  it("routes jerseys to Velotrikot, not Sneakers", () => {
    expect(
      resolveGalaxusProductCategoryPath({ title: "Maillot Manches Courtes Le Col Pro Noir Homme", supplierKey: "ner", sizeRaw: "XL" })
    ).toBe("Sport > Bike > Velobekleidung > Velotrikot");
  });
});

describe("NER size spec rows", () => {
  const row = (title: string, sizeRaw: string) =>
    buildGalaxusSizeSpecRow({ providerKey: "NER_1", sizeRaw, supplierTitle: title, supplierKey: "ner" });

  it("sends Clothing size for an alpha-sized jersey (was Shoe size (EU)=XL)", () => {
    expect(row("Maillot Manches Courtes Le Col Pro Noir Homme", "XL")).toMatchObject({
      SpecificationKey: "Clothing size",
      SpecificationValue: "XL",
    });
  });

  it("sends Trouser size and strips the FR suffix", () => {
    expect(row("Pantalon The North Face Summit Off Width Noir Femme", "34FR")).toMatchObject({
      SpecificationKey: "Trouser size",
      SpecificationValue: "34",
    });
  });

  it("sends Swimming trunks size for jammers", () => {
    expect(row("Jammer Nike Swim HydraStrong Sprayfetti Noir Homme", "34FR")).toMatchObject({
      SpecificationKey: "Swimming trunks size",
    });
  });

  it("sends Shoe size for socks, Bra size for sports bras", () => {
    expect(row("Paire de Chaussettes Aéro LeBram Race Noir", "43-47")?.SpecificationKey).toBe("Shoe size");
    expect(row("Brassière Under Armour Infinity 2.0", "M")?.SpecificationKey).toBe("Bra size");
  });

  it("keeps Shoe size (EU) for real shoes", () => {
    expect(row("Chaussures Running Asics GT-2000 15 Orange/Blanc Homme", "45")).toMatchObject({
      SpecificationKey: "Shoe size (EU)",
      SpecificationValue: "45",
    });
  });
});

describe("size spec kind follows sizeRaw when the title has no signal", () => {
  it("STX alpha-sized item without apparel words → Clothing size, not Shoe size (EU)", () => {
    expect(
      buildGalaxusSizeSpecRow({ providerKey: "STX_1", sizeRaw: "S", supplierTitle: "Palace Ferg Sky Blue", supplierKey: "stx" })
        ?.SpecificationKey
    ).toBe("Clothing size");
  });
});

/**
 * English NER titles (tradeinn feed): "<Brand> <model> <descriptors> <noun>". Prod sample 2026-12-10:
 * 2 366 rows under Shorts, of which 1 427 were short-sleeve T-shirts; 737 sunglasses under Sneakers.
 */
describe("classifyNerGalaxusKind — English titles end with the product noun", () => {
  it.each([
    ["Puma Ess Tape short sleeve T-shirt", "Puma", "tshirt"],
    ["Kruskis Camplife short sleeve T-shirt", "Kruskis", "tshirt"],
    ["Yonex Team 20240 short sleeve polo", "Yonex", "tshirt"],
    ["Etxeondo Alda short sleeve jersey", "Etxeondo", "tshirt"],
    ["Etxeondo Barden short sleeve enduro jersey", "Etxeondo", "bike_jersey"],
    ["Pelagic Dockside Stretch Woven short sleeve shirt", "Pelagic", "hemd"],
    ["Grimey Day Dreamer short sleeve hoodie", "Grimey", "pullover"],
    ["Thousand Bike short gloves", "Thousand", "gloves"],
    ["Hummel Basic short socks 3 pairs", "Hummel", "sport_socks"],
    ["Bridgedale Midweight Merino Performance Boot socks", "Bridgedale", "sport_socks"],
    ["Lacotex Short sleeve base layer", "Lacotex", "base_layer_top"],
    ["Icebreaker 200 Oasis Merino 3/4 base layer pants", "Icebreaker", "base_layer_bottom"],
    ["Golden catch SBK192GR polarized sunglasses", "Golden catch", "sunglasses"],
    ["Timberland TB9086-6209D polarized sunglasses", "Timberland", "sunglasses"],
    ["Oakley Half Jacket 2.0 XL sunglasses", "Oakley", "sunglasses"],
    ["Zeox Element CM202 neck warmer", "Zeox", "ski_mask"],
    ["DEVOLD OF NORWAY Expedition Merino 235 balaclava", "DEVOLD OF NORWAY", "ski_mask"],
    ["Havaianas Top flip flops", "Havaianas", "flip_flops"],
    ["Crocs Bistro clogs", "Crocs", "slippers"],
    ["Golden catch Boots bag", "Golden catch", "bag"],
    ["High peak Torino waist bag", "High peak", "waist_bag"],
    ["Snap climbing Roll Top 20L backpack", "Snap climbing", "backpack"],
    ["Puma Ess Tape sweat pants", "Puma", "trousers"],
    ["Fundango Delon sweat shorts", "Fundango", "shorts"],
    ["Etxeondo Ilun bib tights", "Etxeondo", "bike_pants"],
    ["Pelagic High Spot 18´´ Porp Wash swimming shorts", "Pelagic", "swim_trunks"],
    ["Rip curl Mirage Ultimate bikini top", "Rip curl", "swimsuit"],
    ["Vertigo alpes Vasel hiking shoes", "Vertigo alpes", "hiking_boots"],
    ["Helly hansen Stega hiking boots", "Helly hansen", "hiking_boots"],
    ["Puma Voyage NITRO 3 running shoes", "Puma", "running_shoes"],
    ["Icebug Haze RB9X GORE-TEX trail running shoes", "Icebug", "trail_shoes"],
    ["Hunter Original Short rain boots", "Hunter", "boots"],
    ["Polo Ralph Lauren 809P15746 trainers", "Polo Ralph Lauren", "sneakers"],
    ["Polo ralph lauren 785B18656 short sleeve polo", "Polo ralph lauren", "tshirt"],
    ["Polo ralph lauren 785B20493 sweatshirt", "Polo ralph lauren", "pullover"],
    ["Vans Classic slip-on trainers", "Vans", "sneakers"],
    ["Nebbia Mesh Me sports bra", "Nebbia", "sport_bra"],
    ["Yonex Team skirt", "Yonex", "dress"],
    ["Lolë Alizé Short trench coat", "Lolë", "light_jacket"],
    ["Kruskis Hiking Boots hoodie", "Kruskis", "pullover"],
    ["Dim paris Pockets AD04C17.DP6 panties 3 units", "Dim paris", "underwear"],
    ["Rip curl Double Stitch belt", "Rip curl", "belt"],
    ["VeloToze Short Road 2.0 overshoes", "VeloToze", "gaiters"],
    ["Converse kids Lil Chuck long sleeve jumpsuit", "Converse kids", "apparel"],
    ["Nike Freeze Tag Sprinter short sleeve set", "Nike", "apparel"],
    ["Cocoon Adventure Nightwear short sleeve pyjama", "Cocoon", "apparel"],
  ])("%s → %s", (title, brand, kind) => {
    expect(classifyNerGalaxusKind({ title, brand })).toBe(kind);
  });

  it("real shorts stay shorts", () => {
    expect(classifyNerGalaxusKind({ title: "Etxeondo Ixa Commuter shorts", brand: "Etxeondo" })).toBe("shorts");
    expect(classifyNerGalaxusKind({ title: "Etxeondo Baea bib shorts", brand: "Etxeondo" })).toBe("bike_pants");
    expect(classifyNerGalaxusKind({ title: "Short Running Oxsitis X-Train Noir Femme", brand: "Oxsitis" })).toBe("shorts");
    expect(classifyNerGalaxusKind({ title: "Shorts Under Armour UA TECH GRAPHIC SHORT", brand: "Under Armour" })).toBe("shorts");
  });

  it("works without a brand (title does not open with a product noun)", () => {
    expect(classifyNerGalaxusKind({ title: "Puma Ess Tape short sleeve T-shirt" })).toBe("tshirt");
    expect(classifyNerGalaxusKind({ title: "Golden catch SBK192GR polarized sunglasses" })).toBe("sunglasses");
  });

  it("French titles still lead with the noun, whatever they end with", () => {
    expect(classifyNerGalaxusKind({ title: "Chaussures Homme Topo Athletic MTN Racer 4 Grey / Sunset", brand: "Topo Athletic" })).toBe("sneakers");
    expect(classifyNerGalaxusKind({ title: "Sac de Randonnée Osprey Talon Velocity 20 Bleu Homme", brand: "Osprey" })).toBe("bag");
    expect(classifyNerGalaxusKind({ title: "T-Shirt Manches Courtes Oakley Wire B1B Noir Homme", brand: "Oakley" })).toBe("tshirt");
    expect(classifyNerGalaxusKind({ title: "Lunettes Oakley Sutro Lite Sweep Top", brand: "Oakley" })).toBe("sunglasses");
    expect(classifyNerGalaxusKind({ title: "Veste Hiver LeBram Telegraphe Noir Coupe Ajustée", brand: "LeBram" })).toBe("outdoor_jacket");
    expect(classifyNerGalaxusKind({ title: "NEATT Paire de Chaussettes Hautes Noir / Bleu Marine", brand: "NEATT" })).toBe("sport_socks");
  });

  it("a brand that is itself a noun still classifies a title with no other noun", () => {
    expect(classifyNerGalaxusKind({ title: "Buff Original EcoStretch", brand: "Buff" })).toBe("ski_mask");
    expect(classifyNerGalaxusKind({ title: "Buff Coolnet UV neck warmer", brand: "Buff" })).toBe("ski_mask");
    expect(classifyNerGalaxusKind({ title: "Buff Pack Speed cap", brand: "Buff" })).toBe("cap");
  });

  it("does not guess a leaf for nouns without one", () => {
    // Optical frames, sport belts, replacement lenses: no leaf mapped, previous behaviour kept.
    expect(classifyNerGalaxusKind({ title: "Dsquared DQ5057-015-56 glasses", brand: "Dsquared" })).toBeNull();
    expect(classifyNerGalaxusKind({ title: "Instinct trail Reflex running belt", brand: "Instinct trail" })).toBeNull();
    expect(classifyNerGalaxusKind({ title: "adidas Gazelle Indoor - Trace Brown", brand: "adidas" })).toBeNull();
  });

  it("category path and size spec follow the trailing noun", () => {
    expect(
      resolveGalaxusProductCategoryPath({ title: "Puma Ess Tape short sleeve T-shirt", brand: "Puma", supplierKey: "ner", sizeRaw: "M" })
    ).toBe("Mode > Alles in Mode > Bekleidung > Shirts");
    expect(
      resolveGalaxusProductCategoryPath({ title: "Golden catch SBK192GR polarized sunglasses", brand: "Golden catch", supplierKey: "ner", sizeRaw: "OS" })
    ).toBe("Mode > Alles in Mode > Accessoires > Sonnenbrille");
    const row = (title: string, brand: string, sizeRaw: string) =>
      buildGalaxusSizeSpecRow({ providerKey: "NER_1", sizeRaw, supplierTitle: title, brand, supplierKey: "ner" });
    // Was "Trouser size" (Shorts).
    expect(row("Puma Ess Tape short sleeve T-shirt", "Puma", "M")?.SpecificationKey).toBe("Clothing size");
    // Was "Shoe size (EU)" = "CAT3" (Sneakers).
    expect(row("Loubsol Cutback polarized sunglasses", "Loubsol", "GREY/CAT3")).toBeNull();
    expect(row("Havaianas Top flip flops", "Havaianas", "39")?.SpecificationKey).toBe("Shoe size (EU)");
  });

  it("a new category never changes what is listed (same rows kept as before)", () => {
    const kept: Array<[string, string, string]> = [
      ["Puma Ess Tape short sleeve T-shirt", "Puma", "M"],
      ["Golden catch SBK192GR polarized sunglasses", "Golden catch", "OS"],
      ["Havaianas Top flip flops", "Havaianas", "39"],
      ["Icebreaker 200 Oasis Merino 3/4 base layer pants", "Icebreaker", "M"],
      ["Zeox Element CM202 neck warmer", "Zeox", "OS"],
      ["Vertigo alpes Vasel hiking shoes", "Vertigo alpes", "42"],
      ["Golden catch Boots bag", "Golden catch", "OS"],
      ["High peak Torino waist bag", "High peak", "OS"],
      ["Pelagic High Spot 18´´ Porp Wash swimming shorts", "Pelagic", "32"],
      ["VeloToze Short Road 2.0 overshoes", "VeloToze", "43-45"],
    ];
    for (const [title, brand, sizeRaw] of kept) {
      expect(
        galaxusAssortmentBlockReason({ providerKey: "NER_1", title, brand, sizeRaw, purchasePriceExVatChf: 30 })
      ).toBeNull();
    }
  });
});

describe("NER articles that are not shoes (sent as Sneakers until 30.12.2026)", () => {
  const kind = (title: string, brand: string, sizeRaw: string) => classifyGalaxusProductKind({ title, brand, sizeRaw, supplierKey: "ner" });

  it.each([
    ["Brn Cargo basket", "Brn", "OS"],
    ["Carrera 1137 55-19-145 mm glasses frame", "Carrera", "OS"],
    ["Victoria beckham VB21245515756 woman glasses", "Victoria beckham", "140/55MM"],
    ["Polaroid eyewear 0028/R/BB 51-18-140 mm Reading Glasses", "Polaroid eyewear", "+2.50"],
    ["Tommy hilfiger AM0AM14791 wallet", "Tommy hilfiger", "OS"],
    ["Bidon Elite Jet 950 ml Noir/Gris", "Elite", "OS"],
    ["Casque Route Smith Network Mips Noir", "Smith", "M"],
    ["Oakley Line Miner M Prizm replacement lenses", "Oakley", "PRIZMGARNET/CAT2"],
    ["Jibbitz Pet Turtle charm", "Jibbitz", "OS"],
  ])("%s is neither clothes nor shoes", (title, brand, size) => expect(kind(title, brand, size)).toBe("unknown"));

  it.each([
    ["Radiant RY000011 bracelet", "Radiant", "OS", "bracelet"],
    ["Folli follie 3R16S040Rs-54 ring", "Folli follie", "54", "ring"],
    ["MAUL Sport Rennsteig XT", "MAUL Sport", "48", "apparel"],
    ["Falke Sensitive Berlin", "Falke", "39-42", "sport_socks"],
    ["Falke Shelina 12 DEN", "Falke", "39-42", "hosiery"],
    ["Levi's - Stay Loose Denim - 32/32", "Levi's", "3 2/32", "trousers"],
    ["Carhartt Steel Rugged Flex Ripstop Cargo", "Carhartt", "W34", "trousers"],
    ["Carhartt Marquette Full-Zip", "Carhartt", "SREGULAR", "pullover"],
    ["Reusch Hope R-tex XT", "Reusch", "8.5", "gloves"],
    ["Basil Portland (25 l)", "Basil", "OS", "bag"],
    ["Nike Swoosh Wristband", "Nike", "OS", "wristband"],
    ["Palm Angels Logo Knit Scarf Black/ Off White", "Palm Angels", "OS", "scarf"],
    ["Endura FS260 leg warmers", "Endura", "S-M", "arm_warmers"],
    ["Bracelet de Montre Suunto Dive 1 Silicone 22 mm Wildberry - Rose", "Suunto", "OS", "watch_strap"],
    ["Osprey Kestrel 38 Atlas Blue", "Osprey", "S-M", "backpack"],
  ] as const)("%s → %s", (title, brand, size, expected) => expect(kind(title, brand, size)).toBe(expected));

  // 30.12.2026: a wrong category is corrected, the article stays in the product file.
  const path = (title: string, brand: string, sizeRaw: string) => resolveGalaxusProductCategoryPath({ title, brand, sizeRaw, supplierKey: "ner" }).split(" > ").pop();
  it.each([
    ["Safta Real Betis Triple pencil case", "Safta", "OS", "Etui"],
    ["Dbramante Copenhagen iPhone 15 Pro phone case", "Dbramante", "OS", "Smartphone Hülle"],
    ["Carrera 1137 55-19-145 mm glasses frame", "Carrera", "OS", "Brillen Zubehör"],
    ["Polaroid eyewear 0028/R/BB 51-18-140 mm Reading Glasses", "Polaroid eyewear", "+2.50", "Lesebrille"],
    ["Brn Cargo basket", "Brn", "OS", "Velokorb"],
    ["Contec Cricker pannier rack", "Contec", "26´´", "Gepäckträger"],
    ["VAUDE Karakorum Pro pannier", "VAUDE", "OS", "Velotasche"],
    ["Casque Route Smith Network Mips Noir", "Smith", "M", "Velohelm"],
    ["Bidon Elite Jet 950 ml Noir/Gris", "Elite", "OS", "Trinkflasche + Thermosflasche"],
    ["Éclairage Avant Knog Plus Front Noir", "Knog", "OS", "Velolicht"],
    ["Lunettes de Natation Speedo Fastskin Hyper Elite", "Speedo", "OS", "Schwimmbrille"],
    ["Seland Polar canyoning neoprene suit", "Seland", "XL", "Neoprenanzug"],
    ["Occ motorsport Steering wheel Keychain", "Occ motorsport", "OS", "Schlüsselanhänger"],
    ["Tommy hilfiger AM0AM14791 wallet", "Tommy hilfiger", "OS", "Portemonnaie"],
    ["Fjällräven Räven 28", "Fjällräven", "OS", "Rucksack"],
    ["Barts Witzia", "Barts", "OS", "Mütze"],
    ["Barts Multicol Polar Topographic", "Barts", "OS", "Sturmhaube + Halsschlauch"],
    ["Under Armour W Blitzing Low ADJ", "Under Armour", "OS", "Cap"],
    ["Carhartt Relaxed Tapered Rigby", "Carhartt", "W40REGULAR", "Hosen"],
    ["Puma teamLIGA26 Core", "Puma", "3(39-42)", "Sportsocken"],
    ["Shimano XC302", "Shimano", "WIDE41", "Veloschuhe"],
    ["Paire de Chaussures VTT Neatt Basalte Flat Noir", "Neatt", "42", "Veloschuhe"],
    ["La Sportiva Mantra Chalk chaussons d'escalade", "La Sportiva", "41.5", "Kletterschuhe"],
    ["Asics Gel-Challenger 15 padel shoes", "Asics", "40", "Tennisschuhe"],
    ["Hummel Speed Court indoor court shoes", "Hummel", "49", "Hallenschuhe"],
    ["Aigle Bison 2 rain boots", "Aigle", "45", "Gummistiefel"],
    ["Typhoon Storm 3 Neoprene booties", "Typhoon", "44-45", "Badeschuhe"],
    ["Chaussures de course sur route Brooks Ghost", "Brooks", "42", "Laufschuhe"],
    ["HOKA Bondi 9", "HOKA", "462/3(12)", "Sneakers"],
  ])("%s (%s, %s) → %s", (title, brand, size, leaf) => expect(path(title, brand, size)).toBe(leaf));

  it("keeps on sale what Galaxus did not ask to remove, under its own category", () => {
    const why = (title: string, brand: string, sizeRaw: string) => galaxusAssortmentBlockReason({ title, brand, sizeRaw, supplierKey: "ner", providerKey: "NER_1" });
    expect(why("100percent Strata 2 Goggles", "100percent", "OS")).toBeNull();
    expect(why("Carrera 1137 55-19-145 mm glasses frame", "Carrera", "OS")).toBeNull();
    expect(why("Hummel Speed Court indoor court shoes", "Hummel", "49")).toBeNull();
    expect(why("Shimano XC302 MTB Shoes", "Shimano", "42")).toBeNull();
    expect(why("Tommy hilfiger AM0AM14791 wallet", "Tommy hilfiger", "OS")).toBe("product_type_block");
  });

  it("does not describe a bike rack as sneakers", () => {
    expect(resolveGalaxusDescription({ title: "Contec Cricker pannier rack", brand: "Contec", sizeRaw: "OS", supplierKey: "ner" })).not.toMatch(/sneakers/i);
  });

  it.each([
    ["Air Jordan 1 Low SE", "Jordan", "42", "sneakers"],
    ["Karhu Albatross 82 Black/Black", "Karhu", "38", "sneakers"],
    ["Columbia Woodburn III Mid Omni-Heat", "Columbia", "8.5", "sneakers"],
    ["Puma Rapid Fgag Jr", "Puma", "13K", "sneakers"],
    ["Danner Mountain 600 ID GTX", "Danner", "10MEDIUM", "sneakers"],
    ["Hoka Y Speedgoat 7 Big Kids Fuchsia/ Fuchsia", "HOKA", "38Y", "sneakers"],
    ["Crocs Trailbreak 2 Tech Bone", "Crocs", "43-44", "sneakers"],
    ["Vans Classic Slip-On Pop Sage", "Vans", "38", "sneakers"],
    ["SKX Aero Pulse Slip-In Neutralschuh Damen - dunkelblau, türkis", "Skechers", "39", "running_shoes"],
    ["New Balance U2010 753 Grey Day Pack", "New Balance", "44.5", "sneakers"],
    ["Birkenstock Arizona Soft Footbed", "Birkenstock", "38", "sneakers"],
    ["Hummel Essential Pool Slide", "Hummel", "42", "sandals"],
    ["Geox Spherica Ec16 loafers", "Geox", "43", "halbschuhe"],
    ["PUMA Herren Fußballschuhe Ultra 6", "PUMA", "42.5", "football_boots"],
  ] as const)("%s stays a shoe", (title, brand, size, expected) => expect(kind(title, brand, size)).toBe(expected));

  it("keeps football boots on sale: the parent category « Fussball » means balls only for balls", () => {
    const row = { title: "PUMA Herren Fußballschuhe Ultra 6", brand: "PUMA", sizeRaw: "42.5", supplierKey: "ner", providerKey: "NER_1" };
    expect(galaxusAssortmentBlockReason(row)).toBeNull();
    expect(galaxusAssortmentBlockReason({ ...row, title: "Tommy hilfiger AM0AM14791 wallet", sizeRaw: "OS" })).not.toBeNull();
  });
});

describe("NER articles blocked because the filter read French and English only (30.12.2026)", () => {
  const row = (title: string, brand: string, sizeRaw: string) => ({ title, brand, sizeRaw, supplierKey: "ner", providerKey: "NER_1" });

  it.each([
    ["PUMA teamRISE Poly Trainingsjacke Kids Grün F05", "PUMA", "110-116CM", "pullover"],
    ["JAKO Base Poloshirt Kids Rot F01", "JAKO", "164", "tshirt"],
    ["Erima Stutzenstrumpf Gelb", "Erima", "3(41-43)", "sport_socks"],
    ["Fjällräven Kånken", "Fjällräven", "OS", "backpack"],
    ["Reusch Hope R-tex XT", "Reusch", "8.5", "gloves"],
    ["MAIER SPORTS Herren Skihose Majelletta 2.0", "MAIER SPORTS", "54(KURZ)", "outdoor_pants"],
    ["DU/ER Performance Denim Athletic Taper", "DU/ER", "33W32L", "trousers"],
    ["Falke Wool-Tech Light", "Falke", "M", "apparel"],
    ["Carhartt Hubbard Loose Plaid", "Carhartt", "LREGULAR", "apparel"],
    ["Bucketz Ball Park Sleeveless", "Bucketz", "L", "apparel"],
    ["Trespass Qikpac poncho", "Trespass", "M", "rain_jacket"],
    ["JAKO One S Tasche Rot F100", "JAKO", "M", "unknown"],
    ["Liewood Yanni Grow Printed SS Bodystocking 2-pack", "Liewood", "5 0/56", "apparel"],
    ["CMP Poly Mid", "CMP", "3 9/42", "sport_socks"],
  ] as const)("%s (%s, %s) is on sale as %s", (title, brand, size, expected) => {
    expect(classifyGalaxusProductKind({ title, brand, sizeRaw: size, supplierKey: "ner" })).toBe(expected);
    expect(galaxusAssortmentBlockReason(row(title, brand, size))).toBeNull();
  });

  it("a bag sold in S, M, L goes out as a bag", () => {
    expect(resolveGalaxusProductCategoryPath({ title: "JAKO One S Tasche Rot F100", brand: "JAKO", sizeRaw: "M", supplierKey: "ner" })).toMatch(/ > Tasche$/);
  });

  it("a shoe comes back with a European size only: « 7 » alone is a US or a UK size", () => {
    expect(galaxusAssortmentBlockReason(row("Haglöfs Rosson FG Proof Mid", "Haglöfs", "7"))).toBe("ner_not_apparel");
    expect(galaxusAssortmentBlockReason(row("Shimano RC703", "Shimano", "WIDE41"))).toBeNull();
  });

  it.each([
    ["Bauerfeind Sports Knee Support", "Bauerfeind", "M"],
    ["Otso Running running belt", "Otso", "M"],
    ["Cocoon Packing Cubes Ultralight", "Cocoon", "L"],
  ])("%s stays blocked", (title, brand, size) => expect(galaxusAssortmentBlockReason(row(title, brand, size))).not.toBeNull());
});

describe("leavesGalaxusProductFile", () => {
  const candidate = (id: string, title: string, sizeRaw: string) => ({
    providerKey: id.replace(":", "_").toUpperCase(),
    gtin: "4006381333931",
    sellPriceExVat: 20,
    mapping: { supplierKey: id.split(/[:_]/)[0], gtin: "4006381333931" },
    variant: { supplierVariantId: id, supplierProductName: title, supplierBrand: "Topeak", sizeRaw },
  });
  it("a bike basket nobody can buy leaves the file, unless we have it on the shelf", () => {
    expect(leavesGalaxusProductFile(candidate("ner:1", "Topeak Aero Wedge saddle bag", "OS"), 0)).toBe(true);
    expect(leavesGalaxusProductFile(candidate("ner:1", "Topeak Aero Wedge saddle bag", "OS"), 2)).toBe(false);
  });
  it("what we sell stays, and so do StockX rows and price blocks", () => {
    expect(leavesGalaxusProductFile(candidate("ner:1", "adidas Kit 3 Stripes hoodie", "L"), 0)).toBe(false);
    expect(leavesGalaxusProductFile({ ...candidate("ner:1", "adidas Kit 3 Stripes hoodie", "L"), sellPriceExVat: 900 }, 0)).toBe(false);
    expect(leavesGalaxusProductFile(candidate("stx_1", "Topeak Aero Wedge saddle bag", "OS"), 0)).toBe(false);
  });
});
