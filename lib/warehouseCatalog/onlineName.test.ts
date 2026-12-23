import { describe, expect, it } from "vitest";
import { cleanOnlineName, isJunkName, isMarketplaceImage, isThumbnailUrl } from "./onlineName";

describe("cleanOnlineName", () => {
  it("drops the shop suffix that repeats the name", () => {
    expect(cleanOnlineName("LEGO 40904 Festive Gingerbread Lantern - BRICKshop LEGO 40904 Festive Gingerbread Lantern ; Bra")).toBe(
      "LEGO 40904 Festive Gingerbread Lantern"
    );
  });
  it("drops a one-word shop at the end", () => {
    expect(cleanOnlineName("Star Wars: Mandalorian - Mando, 1000 bitar - Boardgamer")).toBe("Star Wars: Mandalorian – Mando, 1000 pièces");
  });
  it("cuts a repeated opening", () => {
    expect(cleanOnlineName("Ei Electronics Ei200MRF-D Funkmodul Ei Electronics Ei200MRF-D")).toBe("Ei Electronics Ei200MRF-D Funkmodul");
  });
  it("removes shop labels and size words", () => {
    expect(cleanOnlineName("Happy Plugs. Varenummer")).toBe("Happy Plugs");
    expect(cleanOnlineName("-. Manufacturer. . Manufacturer. SAS MAILLON")).toBe("SAS MAILLON");
    expect(cleanOnlineName("essentials shorts small Waist Size")).toBe("essentials shorts");
  });
  it("turns supplier language labels into a short code", () => {
    expect(cleanOnlineName("Pokémon – Mega Evolution – 30th Celebration (ME5.5) – Ditto Premium Collection — Sprache: Englisch")).toBe(
      "Pokémon – Mega Evolution – 30th Celebration (ME5.5) – Ditto Premium Collection (EN)"
    );
    expect(cleanOnlineName("Pokémon – Mega Evolution – Figure Collection — Sprache: Französisch, Variation: Mew")).toBe(
      "Pokémon – Mega Evolution – Figure Collection – Mew (FR)"
    );
  });
  it("keeps real model segments", () => {
    expect(cleanOnlineName("Pokémon – Mega Evolution – 30th Celebration (ME5.5) – Ditto Premium Collection")).toBe(
      "Pokémon – Mega Evolution – 30th Celebration (ME5.5) – Ditto Premium Collection"
    );
    expect(cleanOnlineName("Nike Dri-FIT Park III White")).toBe("Nike Dri-FIT Park III White");
  });
});

describe("isJunkName", () => {
  it("flags names that are only a company", () => {
    expect(isJunkName("SAS MAILLON", "-. Manufacturer.")).toBe(true);
    expect(isJunkName("Happy Plugs", "Happy Plugs")).toBe(true);
    expect(isJunkName("Konami Digital Entertainment B", "Konami Digital")).toBe(true);
    expect(isJunkName("", null)).toBe(true);
  });
  it("accepts real product names", () => {
    expect(isJunkName("LEGO 40904 Festive Gingerbread Lantern", "LEGO")).toBe(false);
    expect(isJunkName("Ei Electronics Ei200MRF-D Funkmodul", "Ei Electronics")).toBe(false);
    expect(isJunkName("New Balance 9060 (GS)", "New Balance")).toBe(false);
    expect(isJunkName("ASICS Novablast 5", "ASICS")).toBe(false);
    expect(isJunkName("Nike Dri-FIT Park III White", "Nike")).toBe(false);
  });
});

describe("isThumbnailUrl", () => {
  it("knows search thumbnails", () => {
    expect(isThumbnailUrl("https://serpapi.com/searches/6b29/images/abc.jpeg")).toBe(true);
    expect(isThumbnailUrl("https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9")).toBe(true);
    expect(isThumbnailUrl("https://m.media-amazon.com/images/I/61o9q30VirS._AC_SX148_SY213_QL70_.jpg")).toBe(true);
  });
  it("keeps real pictures", () => {
    expect(isThumbnailUrl("https://www.lego.com/cdn/cs/set/assets/blt35/40904_Prod.png")).toBe(false);
    expect(isThumbnailUrl("https://m.media-amazon.com/images/I/61o9q30VirS._AC_SL1500_.jpg")).toBe(false);
    expect(isThumbnailUrl("https://cdn.shopify.com/s/files/1/0473/files/puma.jpg")).toBe(false);
  });
  it("knows marketplace listing photos", () => {
    expect(isMarketplaceImage("https://i.ebayimg.com/images/g/U78AAeSwpNVrGdkZ/s-l1200.jpg")).toBe(true);
    expect(isMarketplaceImage("https://www.lego.com/cdn/x.png")).toBe(false);
  });
});
