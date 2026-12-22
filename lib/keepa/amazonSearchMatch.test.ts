import { describe, expect, it } from "vitest";
import { matchesModel, parseBoughtLastMonth, searchQueryFor } from "./amazonSearchMatch";

describe("amazonSearchMatch", () => {
  it("drops the gender suffix from the query", () => {
    expect(searchQueryFor("UGG Lowmel Sand (Women's)")).toBe("UGG Lowmel Sand");
  });
  it("matches glued German titles on brand + model words", () => {
    expect(matchesModel("UGG Lowmel Sand (Women's)", "UGG", "UGG Damen LowmelSneaker Freizeitschuhe")).toBe(true);
    expect(matchesModel("Nike Air Max 90 Black", "Nike", "Nike Herren Air Max 270 Sneaker")).toBe(false);
    expect(matchesModel("UGG Lowmel (Women's)", "UGG", "UGG Damen LowmelSneaker Freizeitschuhe")).toBe(true);
    expect(matchesModel("Nike Air Max 270 Black White", "Nike", "Nike Herren Air Max 270 Sneaker")).toBe(true);
    expect(matchesModel("UGG Lowmel Sand", "UGG", "Mishansha Damen Winterschuhe")).toBe(false);
    expect(matchesModel("LEGO Botanical Collection Orchid Set 10311", "LEGO", "LEGO Botanicals Mini Orchidee 40725")).toBe(false);
    expect(matchesModel("LEGO Botanical Collection Orchid Set 10311", "LEGO", "LEGO 10311 Icons Orchidee Botanical Collection")).toBe(true);
  });
  it("reads Amazon's bought-last-month badge in DE/EN/FR", () => {
    expect(parseBoughtLastMonth("50+ Mal im letzten Monat gekauft")).toBe(50);
    expect(parseBoughtLastMonth("1K+ bought in past month")).toBe(1000);
    expect(parseBoughtLastMonth("1.000+ achetés au cours du mois dernier")).toBe(1000);
    expect(parseBoughtLastMonth("")).toBeNull();
  });
});
