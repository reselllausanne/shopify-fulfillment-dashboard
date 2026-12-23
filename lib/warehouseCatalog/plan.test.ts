import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { brandFromName, decideWarehouseCatalog, topNotSellableReason, uniqueImages, type ArticleFacts, type SiblingRow } from "./plan";

const GTIN = "196149312347";

function article(over: Partial<ArticleFacts> = {}): ArticleFacts {
  return {
    gtinKey: GTIN,
    gtin: GTIN,
    name: "Nike Dunk Low Panda",
    brand: "Nike",
    styleCode: "DD1391-100",
    colorway: "White/Black",
    sizeLabel: "42",
    sizeEu: "42",
    imageUrl: null,
    productFamily: "FOOTWEAR",
    kickdbVariantId: null,
    pairs: 2,
    owners: ["OWN"],
    skipReasons: {},
    ...over,
  };
}

function sibling(over: Partial<SiblingRow> = {}): SiblingRow {
  return {
    supplierVariantId: `stx_${GTIN}`,
    providerKey: `STX_${GTIN}`,
    supplierKey: "stx",
    mappingGtin: GTIN,
    mappingStatus: "MATCHED",
    price: 120,
    stock: 0,
    brand: "Nike",
    name: "Nike Dunk Low Retro White Black",
    productType: "Sneakers",
    colorway: null,
    gender: "men",
    sizeRaw: "US 8.5",
    images: ["https://img.example/stx.jpg"],
    rawImages: ["https://img.example/stx.jpg"],
    inMaster: true,
    inOffer: false,
    stockQty: 0,
    ...over,
  };
}

const base = {
  mirror: { qty: 2, onHand: 2, priceChf: 110 },
  siblings: [] as SiblingRow[],
  kickdb: null,
  enrichment: null,
  prior: null,
  catalogPriceChf: null,
  env: {},
};

describe("decideWarehouseCatalog", () => {
  beforeEach(() => {
    process.env.GALAXUS_FASHION_ONLY = "1";
    process.env.GALAXUS_MAX_RETAIL_CHF = "5000";
  });
  afterEach(() => {
    delete process.env.GALAXUS_FASHION_ONLY;
    delete process.env.GALAXUS_MAX_RETAIL_CHF;
    delete process.env.WAREHOUSE_GALAXUS_ALL_GOODS;
  });

  it("an article without a barcode is named, never dropped", () => {
    const d = decideWarehouseCatalog({ ...base, article: article({ gtinKey: "item:abc", gtin: "" }) });
    expect(d.state).toBe("NOT_SELLABLE");
    expect(d.reason).toBe("sans code-barres");
  });

  it("no sellable pair: the biggest reason is given, and the live offer of someone else is named", () => {
    const d = decideWarehouseCatalog({
      ...base,
      article: article({ skipReasons: { PARTNER_NO_PRICE: 3, BOX: 1 } }),
      mirror: { qty: 0, onHand: 4, priceChf: null },
      siblings: [sibling({ inOffer: true, stockQty: 5 })],
    });
    expect(d.state).toBe("NOT_SELLABLE");
    expect(d.reason).toBe("déposant : pas de prix saisi");
    expect(d.liveKey).toBe(`STX_${GTIN}`);
    expect(d.whs).toBeNull();
  });

  it("all pairs reserved: says so", () => {
    const d = decideWarehouseCatalog({ ...base, article: article(), mirror: { qty: 0, onHand: 2, priceChf: 110 } });
    expect(d.reason).toMatch(/réservées/);
  });

  it("another catalogue row already live carries our pairs: no row of our own", () => {
    const d = decideWarehouseCatalog({ ...base, article: article(), siblings: [sibling({ inOffer: true, stockQty: 3 })] });
    expect(d.state).toBe("LIVE");
    expect(d.liveKey).toBe(`STX_${GTIN}`);
    expect(d.whs).toBeNull();
  });

  it("a StockX key Galaxus already sold under keeps the barcode: no new WHS_ key (Galaxus would not activate it)", () => {
    const d = decideWarehouseCatalog({ ...base, article: article(), siblings: [sibling({ inMaster: false, stock: 13, galaxusSold: 10 })] });
    expect(d.state).toBe("LIVE");
    expect(d.liveKey).toBe(`STX_${GTIN}`);
    expect(d.whs).toBeNull();
    expect(d.detail).toMatch(/déjà vendue sur Galaxus/);
  });

  it("a StockX key Galaxus received before, never sold, keeps the barcode too", () => {
    const d = decideWarehouseCatalog({ ...base, article: article(), siblings: [sibling({ inMaster: false, stock: 0, galaxusSold: 0, galaxusKnown: true })] });
    expect(d.state).toBe("LIVE");
    expect(d.liveKey).toBe(`STX_${GTIN}`);
    expect(d.whs).toBeNull();
    expect(d.detail).toMatch(/déjà connue sur Galaxus/);
  });

  it("the key Galaxus sold under wins over one it only received", () => {
    const d = decideWarehouseCatalog({
      ...base,
      article: article(),
      siblings: [
        sibling({ supplierVariantId: "stx_a", providerKey: "STX_0" + GTIN, galaxusKnown: true }),
        sibling({ supplierVariantId: "stx_b", galaxusSold: 2 }),
      ],
    });
    expect(d.liveKey).toBe(`STX_${GTIN}`);
  });

  it("an old REI_ or WEL_ record Galaxus has keeps the barcode; NER_, EXL_ and WEL Pokémon never do", () => {
    const rei = decideWarehouseCatalog({ ...base, article: article(), siblings: [sibling({ supplierVariantId: `rei_${GTIN}`, providerKey: `REI_${GTIN}`, supplierKey: "rei", galaxusKnown: true })] });
    expect(rei.state).toBe("LIVE");
    expect(rei.liveKey).toBe(`REI_${GTIN}`);
    expect(rei.whs).toBeNull();
    for (const s of [
      sibling({ supplierVariantId: `ner_${GTIN}`, providerKey: `NER_${GTIN}`, supplierKey: "ner", galaxusSold: 3 }),
      sibling({ supplierVariantId: `exl_${GTIN}`, providerKey: `EXL_${GTIN}`, supplierKey: "exl", galaxusSold: 3 }),
      sibling({ supplierVariantId: `wel_${GTIN}`, providerKey: `WEL_${GTIN}`, supplierKey: "wel", galaxusKnown: true, name: "Pokémon TCG Binder", brand: "The Pokemon Company" }),
    ]) {
      // Never their key; the Pokémon title then also makes the article a card (blocked on its own).
      expect(decideWarehouseCatalog({ ...base, article: article(), siblings: [s] }).liveKey ?? null).toBeNull();
    }
  });

  it("a StockX key wins over an old supplier record, unless only the supplier key sold", () => {
    const rei = (over: Partial<SiblingRow> = {}) => sibling({ supplierVariantId: `rei_${GTIN}`, providerKey: `REI_${GTIN}`, supplierKey: "rei", galaxusKnown: true, ...over });
    expect(decideWarehouseCatalog({ ...base, article: article(), siblings: [rei(), sibling({ galaxusKnown: true })] }).liveKey).toBe(`STX_${GTIN}`);
    expect(decideWarehouseCatalog({ ...base, article: article(), siblings: [rei({ galaxusSold: 2 }), sibling({ galaxusKnown: true })] }).liveKey).toBe(`REI_${GTIN}`);
  });

  it("a key Galaxus never received nor sold, or a partner key Galaxus knows, does not keep the barcode", () => {
    for (const s of [
      sibling({ galaxusSold: 0 }),
      sibling({ supplierVariantId: `ner_${GTIN}`, providerKey: `NER_${GTIN}`, supplierKey: "ner", galaxusKnown: true }),
      sibling({ supplierVariantId: `ner_${GTIN}`, providerKey: `NER_${GTIN}`, supplierKey: "ner", galaxusSold: 4 }),
      sibling({ galaxusSold: 3, price: null }),
    ]) {
      const d = decideWarehouseCatalog({ ...base, article: article(), siblings: [s] });
      expect(d.whs?.providerKey).toBe(`WHS_${GTIN}`);
    }
  });

  it("a row in the product file but without price/stock lines does not count as live: our row takes over, with its data", () => {
    const d = decideWarehouseCatalog({ ...base, article: article(), siblings: [sibling()] });
    expect(d.state).toBe("WAITING");
    expect(d.whs).toMatchObject({
      supplierVariantId: `whs:${GTIN}`,
      providerKey: `WHS_${GTIN}`,
      gtin: GTIN,
      supplierSku: "DD1391-100",
      brand: "Nike",
      name: "Nike Dunk Low Retro White Black",
      productType: "Sneakers",
      sizeRaw: "US 8.5",
      images: ["https://img.example/stx.jpg"],
      price: 110,
      stock: 2,
    });
  });

  it("an article nothing else lists is created from the shelf data (NER manual product)", () => {
    const d = decideWarehouseCatalog({
      ...base,
      article: article({ name: "New Balance 1906R Silver", brand: null, styleCode: null, imageUrl: "https://img.example/ner.jpg", owners: ["NER"] }),
    });
    expect(d.state).toBe("WAITING");
    expect(d.whs).toMatchObject({ brand: "New Balance", name: "New Balance 1906R Silver", supplierSku: `WHS-${GTIN}`, sizeRaw: "EU 42", productType: "Sneakers" });
  });

  it("price falls back to the catalogue price, then to the shop price without VAT", () => {
    const one = decideWarehouseCatalog({ ...base, article: article({ imageUrl: "https://img.example/a.jpg" }), mirror: { qty: 1, onHand: 1, priceChf: null }, catalogPriceChf: 95 });
    expect(one.whs?.price).toBe(95);
    const two = decideWarehouseCatalog({
      ...base,
      article: article({ imageUrl: "https://img.example/a.jpg" }),
      mirror: { qty: 1, onHand: 1, priceChf: null },
      enrichment: { status: "FOUND", brand: null, name: null, images: [], shopPriceChf: 108.1, lastTriedAt: new Date() },
    });
    expect(two.whs?.price).toBe(100);
  });

  it("missing data asks for an online lookup, then says it was searched", () => {
    const first = decideWarehouseCatalog({ ...base, article: article({ brand: null, name: "Mystery thing" }) });
    expect(first.state).toBe("MISSING_DATA");
    expect(first.reason).toBe("manque : photo, marque");
    expect(first.needsEnrichment).toBe(true);
    expect(first.detail).toMatch(/en cours/);

    const after = decideWarehouseCatalog({
      ...base,
      article: article({ brand: null, name: "Mystery thing" }),
      enrichment: { status: "NOT_FOUND", brand: null, name: null, images: [], shopPriceChf: null, lastTriedAt: new Date() },
    });
    expect(after.detail).toMatch(/sans résultat/);
  });

  it("online pictures complete the row", () => {
    const d = decideWarehouseCatalog({
      ...base,
      article: article(),
      enrichment: { status: "FOUND", brand: "Nike", name: null, images: ["https://img.example/g.jpg"], shopPriceChf: null, lastTriedAt: new Date() },
    });
    expect(d.state).toBe("WAITING");
    expect(d.whs?.images).toEqual(["https://img.example/g.jpg"]);
  });

  it("a bad check digit is reported, not guessed", () => {
    const d = decideWarehouseCatalog({ ...base, article: article({ gtinKey: "196149312345", gtin: "196149312345" }) });
    expect(d.state).toBe("MISSING_DATA");
    expect(d.reason).toMatch(/chiffre de contrôle/);
  });

  it("a Pokémon card is blocked by the fashion-only rule, with the switch named; the switch lifts it", () => {
    const pokemon = article({ name: "Pokémon TCG Scarlet & Violet 151 Booster Box", brand: "Pokémon", productFamily: "POKEMON", imageUrl: "https://img.example/p.jpg", styleCode: null });
    const blocked = decideWarehouseCatalog({ ...base, article: pokemon });
    expect(blocked.state).toBe("BLOCKED");
    expect(blocked.detail).toMatch(/WAREHOUSE_GALAXUS_ALL_GOODS=1/);
    expect(blocked.whs).toBeNull();

    process.env.WAREHOUSE_GALAXUS_ALL_GOODS = "1";
    const lifted = decideWarehouseCatalog({ ...base, article: pokemon, env: { WAREHOUSE_GALAXUS_ALL_GOODS: "1" } });
    expect(lifted.state).toBe("WAITING");
    expect(lifted.whs?.productType).toBe("Trading Cards");
  });

  it("a product nothing can name is held (it would go out as « Sneakers »); a known shoe is not", () => {
    const junk = decideWarehouseCatalog({ ...base, article: article({ name: "Konami Digital Entertainment B", brand: "Konami Digital", productFamily: null, sizeLabel: null, sizeEu: null, imageUrl: "https://img.example/k.jpg" }) });
    expect(junk).toMatchObject({ state: "MISSING_DATA", reason: "catégorie inconnue", whs: null });
    const shoe = decideWarehouseCatalog({ ...base, article: article({ name: "Anta Kai 3 Mother's Love", brand: "Anta", imageUrl: "https://img.example/kai.jpg" }) });
    expect(shoe.state).toBe("WAITING");
    expect(shoe.whs?.productType).toBe("Sneakers");
  });

  it("a non-shoe gets its kind from a warehouse rule or from the shop that lists the barcode, and carries it", () => {
    process.env.WAREHOUSE_GALAXUS_ALL_GOODS = "1";
    const off = { productFamily: null, sizeLabel: null, sizeEu: null, styleCode: null, imageUrl: "https://img.example/x.jpg" };
    const needoh = decideWarehouseCatalog({ ...base, article: article({ ...off, name: "NeeDoh Teenie Funky Pups Squishy Fidget Toy Set of 3 Multicolor", brand: "NeeDoh" }) });
    expect(needoh).toMatchObject({ state: "WAITING", whs: { productType: "kind:fidget_toy" } });
    const quest = decideWarehouseCatalog({ ...base, article: article({ ...off, name: "Meta Quest 3 512GB VR Headset (US) Plug", brand: "Meta" }) });
    expect(quest.whs?.productType).toBe("kind:vr_headset");
    const dice = decideWarehouseCatalog({
      ...base,
      article: article({ ...off, name: "Dice Set: Translucent - Red/White - 12mm - d6 (36)", brand: "Chessex" }),
      siblings: [sibling({ supplierVariantId: `wel_${GTIN}`, providerKey: `WEL_${GTIN}`, supplierKey: "wel", brand: "Chessex", name: "Dice Set: Translucent - Red/White - 12mm - d6 (36)", productType: "Accessories", gender: null, sizeRaw: null, inMaster: false })],
    });
    expect(dice.state).toBe("WAITING");
    expect(dice.whs?.productType).toMatch(/^kind:(dice|game_accessory)$/);
  });

  it("the article's own name goes before the name a web search returned", () => {
    const d = decideWarehouseCatalog({
      ...base,
      article: article({ name: "Jordan Luka 4 Gone Ranching", brand: "Jordan", imageUrl: "https://img.example/luka.jpg" }),
      enrichment: { status: "FOUND", brand: "Jordan", name: "Jordan Luka 4 Gone IB7903-100 Specifikacija i karakteristike", images: [], shopPriceChf: null, lastTriedAt: new Date() },
    });
    expect(d.whs?.name).toBe("Jordan Luka 4 Gone Ranching");
  });

  it("our own row live: LIVE under WHS_", () => {
    const ours = sibling({ supplierVariantId: `whs:${GTIN}`, providerKey: `WHS_${GTIN}`, supplierKey: "whs", inOffer: true, stockQty: 2, stock: 2 });
    const d = decideWarehouseCatalog({ ...base, article: article({ imageUrl: "https://img.example/a.jpg" }), siblings: [ours] });
    expect(d.state).toBe("LIVE");
    expect(d.liveKey).toBe(`WHS_${GTIN}`);
  });

  it("waiting detail follows the product file: created → in the snapshot → received by Galaxus", () => {
    const a = article({ imageUrl: "https://img.example/a.jpg" });
    expect(decideWarehouseCatalog({ ...base, article: a }).detail).toMatch(/prochain passage/);
    expect(decideWarehouseCatalog({ ...base, article: a, prior: { state: "WAITING", masterSeenAt: new Date(), productSentAt: null } }).detail).toMatch(/chaque nuit/);
    expect(decideWarehouseCatalog({ ...base, article: a, prior: { state: "WAITING", masterSeenAt: new Date(), productSentAt: new Date() } }).detail).toMatch(/a reçu la fiche/);
  });
});

describe("helpers", () => {
  it("uniqueImages drops duplicates (query ignored) and non-URLs", () => {
    expect(uniqueImages([["https://a/x.jpg?w=1", "nope", null], ["https://a/x.jpg?w=2", "https://a/y.jpg"]])).toEqual(["https://a/x.jpg?w=1", "https://a/y.jpg"]);
  });
  it("brandFromName reads the start of the name", () => {
    expect(brandFromName("Air Jordan 1 Low")).toBe("Jordan");
    expect(brandFromName("New Balance 9060")).toBe("New Balance");
    expect(brandFromName("Something else")).toBeNull();
  });
  it("topNotSellableReason picks the reason with most pairs", () => {
    expect(topNotSellableReason({ BOX: 1, NOT_NEW: 3 })).toBe("état : pas neuve");
    expect(topNotSellableReason({})).toBeNull();
  });
});
