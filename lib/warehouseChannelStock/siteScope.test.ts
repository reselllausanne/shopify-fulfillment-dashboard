import { describe, expect, it } from "vitest";
import { siteScope } from "./siteScope";

const off = (name: string, brand: string | null = null, productType: string | null = "Collectibles") => siteScope({ name, brand, productType }).ok === false;
const on = (name: string, brand: string | null = null, productType: string | null = null) => siteScope({ name, brand, productType }).ok === true;

describe("siteScope (website: fashion + collectibles only)", () => {
  it("keeps electronics, audio, parts and board games off the site (2026-12-23 pages)", () => {
    expect(off("BBB Cycling DiscStop HP BBS-80S – plaquettes de frein SRAM Maven", "BBB Cycling")).toBe(true);
    expect(off("LUXULA Lampe LED G9, 7 W, 700 lm", "LUXULA")).toBe(true);
    expect(off("NONAME Câble de raccordement DisplayPort 5,0 m", "NONAME")).toBe(true);
    expect(off("Chessex Dice Set: Translucent - Red/White - 12mm - d6 (36)", "Chessex")).toBe(true);
    expect(off("Star Wars: Mandalorian – Mando, 1000 pièces", "Resell Lausanne")).toBe(true);
    expect(off("Atomic Mass Games Star Wars: Legion - Arc Troopers (EN/DE/FR/ES)", "Atomic Mass Games")).toBe(true);
    expect(off("Ei Electronics Ei200MRF-D Funkmodul", "Ei Electronics")).toBe(true);
    expect(off("Happy Plugs Joy – écouteurs sans fil violet", "Happy Plugs")).toBe(true);
    expect(off("Arcane Tinmen Board Game Sleeves: Standard (100)", "Arcane Tinmen")).toBe(true);
    expect(off("Patchwork (Revised Edition) (EN)", "Resell Lausanne")).toBe(true);
    expect(off(". Manufacturer. SAS MAILLON", "-. Manufacturer.", null)).toBe(true);
  });

  it("keeps fashion and the site's collectibles", () => {
    expect(on("NeeDoh Teenie Funky Pups Squishy Fidget Toy Set of 3", "NeeDoh", "Collectibles")).toBe(true);
    expect(on("Pokémon – Mega Evolution – 30th Celebration (ME5.5) – Ditto Premium Collection", "Pokémon", "Collectibles")).toBe(true);
    expect(on("Yu-Gi-Oh! Structure Deck: Fire Kings (DE)", "Konami", "Collectibles")).toBe(true);
    expect(on("LEGO 40904 Festive Gingerbread Lantern", "LEGO", "Collectibles")).toBe(true);
    expect(on("The North Face Unisex Dock Worker Recycled Beanie Hat", "The North Face", "Collectibles")).toBe(true);
    expect(on("ASICS Novablast 5", "ASICS")).toBe(true);
    expect(on("Chaussettes Nike U NK EVERYDAY CUSH CREW 3PR", "Nike")).toBe(true);
    expect(on("essentials shorts small Waist Size", "Essentials")).toBe(true);
    expect(on("Nike Dri-FIT Park III Red", "Nike", "Streetwear")).toBe(true);
    expect(on("Supreme Hanes Boxer Briefs (4 Pack) White", "Supreme")).toBe(true);
  });

  it("reads words that start with an accent", () => {
    expect(siteScope({ name: "Joy – écouteurs sans fil violet", brand: "Inconnu", productType: "Collectibles" }).why).toBe("audio");
    expect(on("Écharpe en laine noire", "Inconnu")).toBe(true);
  });

  it("does not take fashion words for electronics", () => {
    expect(on("Nike Air Force 1 Low Mickey Mouse", "Nike")).toBe(true);
    expect(on("Patagonia Retro Pile Fleece Jacket", "Patagonia")).toBe(true);
    expect(on("Stüssy Long Sleeve Tee Black", "Stüssy")).toBe(true);
    expect(on("Chaussures des champions", "Nike")).toBe(true);
  });
});
