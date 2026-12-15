import { describe, expect, it } from "vitest";
import { fileMatchesModel } from "./match";

const file = (title: string, variant: string | null) => ({ productTitle: title, lineItems: [{ title, variantTitle: variant }] });

describe("returns desk: a barcode finds the announced return", () => {
  const model = { brand: "Nike", name: "Dunk Low Retro White Black", sizeLabel: "42.5", sizeEu: "42.5" };
  it("same model and size", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black Panda", "EU 42.5"), model)).toBe(true);
  });
  it("same model, another size", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black", "EU 44"), model)).toBe(false);
  });
  it("another model", () => {
    expect(fileMatchesModel(file("Jordan 4 Retro White Cement", "EU 42.5"), model)).toBe(false);
  });
  it("size written 42 1/2", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black", "42 1/2"), model)).toBe(true);
  });
  it("no size on the file: the model is enough", () => {
    expect(fileMatchesModel(file("Nike Dunk Low Retro White Black", null), model)).toBe(true);
  });
});
