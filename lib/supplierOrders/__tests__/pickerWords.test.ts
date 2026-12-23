import { describe, expect, it } from "vitest";
import { restockNote } from "../orders";
import { restockSize } from "../restock";
import { linksToOrder, stateText } from "../unitWords";

describe("supplier picker: every open order (Théo 23.12)", () => {
  it("links only the pairs nobody bought yet", () => {
    expect(linksToOrder("ORDERED")).toBe(true);
    expect(linksToOrder("IN_STOCK")).toBe(true);
    for (const s of ["BOUGHT", "IN_TRANSIT", "ARRIVED", "PICKED", "PACKED"]) expect(linksToOrder(s)).toBe(false);
  });

  it("says the state with the supplier and its reference", () => {
    expect(stateText({ state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-F30A9SQLRE" })).toBe("Achetée · STOCKX 03-F30A9SQLRE");
    expect(stateText({ state: "IN_TRANSIT", supplierName: "STOCKX", supplierRef: null })).toBe("En route vers nous · STOCKX");
    expect(stateText({ state: "IN_STOCK", supplierName: "STOCKX", supplierRef: "x" })).toBe("En stock");
    expect(stateText({ state: "ARRIVED" })).toBe("Arrivée");
  });

  it("notes a restock line taken from an order already bought", () => {
    expect(restockNote({ orderRef: "218547268", state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-141L5WBFUZ" })).toBe(
      "Réassort · commande 218547268 déjà achetée · STOCKX 03-141L5WBFUZ"
    );
  });
});

describe("restock sizes", () => {
  it("reads EU first, never « EU EU »", () => {
    expect(restockSize("42", "US 8.5")).toBe("EU 42");
    expect(restockSize("EU 42", null)).toBe("EU 42");
    expect(restockSize(null, "M")).toBe("M");
    expect(restockSize("", "")).toBeNull();
  });
});
