import { describe, expect, it } from "vitest";
import { classifyNerGalaxusKind } from "@/app/lib/nerGalaxusCategories";
import { shortenGalaxusTitle } from "@/galaxus/exports/masterSpecsFeed";
import { resolveGalaxusProductCategoryPath } from "./productClassification";
import { buildGalaxusSizeSpecRow, childSizeToCm, isOwnGarmentSizeKey } from "./sizeSpecifications";

const ner = (title: string, brand: string, sizeRaw: string) => {
  const r = buildGalaxusSizeSpecRow({ providerKey: "NER_1", supplierTitle: title, brand, sizeRaw, supplierKey: "ner" });
  return r && [r.SpecificationKey, r.SpecificationValue];
};
const leaf = (title: string, brand: string, sizeRaw: string) =>
  resolveGalaxusProductCategoryPath({ title, brand, sizeRaw, supplierKey: "ner" }).split(" > ").pop();

describe("childSizeToCm", () => {
  it("turns an age into body height", () => {
    const cases = { "4YEARS": "104CM", "8YEARS": "128CM", "14YEARS": "164CM", "16YEARS": "176CM", "6MONTHS": "68CM", "24MONTHS": "92CM" };
    for (const [age, cm] of Object.entries(cases)) expect(childSizeToCm(age)).toBe(cm);
  });
  it("turns an age range into a height range", () => {
    expect(childSizeToCm("9-10YEARS")).toBe("134-140CM");
    expect(childSizeToCm("12-18MONTHS")).toBe("80-86CM");
    expect(childSizeToCm("24MONTHS-3YEARS")).toBe("92-98CM");
    expect(childSizeToCm("XS(122-128)")).toBe("122-128CM");
  });
  it("leaves adult ages, head sizes and letters alone", () => {
    for (const v of ["18YEARS", "18-20YEARS", "48-52CM(2-5YEARS)", "M", "38", "M(38/40)", "31-34(7-8YEARS)", ""]) expect(childSizeToCm(v)).toBeNull();
  });
});

describe("size key and value sent to Galaxus", () => {
  it("child clothes go out in cm, gloves keep their size", () => {
    expect(ner("Joma Lider short sleeve T-shirt", "Joma", "12YEARS")).toEqual(["Clothing size", "152CM"]);
    expect(ner("CMP 3T51644 pants", "CMP", "8YEARS")).toEqual(["Trouser size", "128CM"]);
    expect(ner("Level Beam gloves", "Level", "8YEARS")).toEqual(["Glove size", "8YEARS"]);
  });
  it("uses the key Galaxus asks for", () => {
    expect(ner("Cuissard Court LeBram Turini Noir", "LeBram", "XS")).toEqual(["Trouser size", "XS"]);
    expect(ner("Hurley Tiki Itsy Bitsy bikini top", "Hurley", "L")).toEqual(["Bikini size", "L"]);
    expect(ner("Aquafeel 2563720 swimsuit", "Aquafeel", "38")).toEqual(["Clothing size", "38"]);
    expect(ner("Puma 701234801 bra", "Puma", "75")).toEqual(["Bra size", "75"]);
    expect(ner("G-Star Stadial blazer", "G-Star", "S")).toEqual(["Suit size", "S"]);
    expect(ner("Mascot Advanced pants", "Mascot", "50")).toEqual(["Workwear size", "50"]);
  });
  it("repairs broken letters and waist sizes", () => {
    expect(ner('Carhartt WIP - Single Knee Pant "Dearborn" Canvas - 34/32', "Carhartt WIP", "3 4/34")?.[1]).toBe("34/34");
    expect(ner("Nike Park VIII Trikot Damen Lila F547", "Nike", "M(38/40)")).toEqual(["Clothing size", "M"]);
    expect(ner("BOSS Tee 12 T-shirt", "BOSS", "XXXL")?.[1]).toBe("3XL");
  });
  it("marks the keys that StockX rows send next to Clothing size", () => {
    expect(["Trouser size", "Glove size", "Clothing size", "Shoe size (EU)", "Length (cm)"].map(isOwnGarmentSizeKey)).toEqual([true, true, false, false, false]);
  });
});

describe("German titles and unknown nouns of NER shops", () => {
  it("reads the German noun in the middle of the title", () => {
    expect(leaf("Nike Park 20 Regenjacke Kids Rot F657", "Nike", "S(128-137)")).toBe("Regenjacken");
    expect(leaf("adidas Tabela 27 Trikot Kids Grün", "adidas", "152")).toBe("Shirts");
    expect(leaf("JAKO One Trainingshose Kids Grau F830", "JAKO", "164")).toBe("Hosen");
    expect(leaf("Nike Classic II Cushion OTC Stutzen Gelb F719", "Nike", "XS(30-34)")).toBe("Sportsocken");
  });
  it("keeps ski jackets on a leaf Galaxus accepts, and tights out of the trousers", () => {
    expect(leaf("CMP Twill-Skijacke mit abnehmbarer Kapuze", "CMP", "176")).toBe("Winterjacken");
    expect(classifyNerGalaxusKind({ title: "Falke High Waist 20 DEN Damen Strumpfhose", brand: "Falke" })).toBe("hosiery");
  });
  it("sends XXS where the shop writes 2XS, which Galaxus refuses", () => {
    expect(ner("CMP Stretch hiking pants", "CMP", "2XS")).toEqual(["Trouser size", "XXS"]);
    expect(ner("Level Beam gloves", "Level", "2XS")).toEqual(["Glove size", "XXS"]);
    expect(ner("Nike Park 20 short sleeve T-shirt", "Nike", "2XS")).toEqual(["Clothing size", "XXS"]);
  });
  it("cuts a name at a word, within the 100 characters Galaxus takes", () => {
    const long = "Carhartt FR Relaxed Straight Steel Rugged Flex Canvas Multi-norm Double-front Cargo Dungaree Trousers Black";
    expect(shortenGalaxusTitle(long)).toBe("Carhartt FR Relaxed Straight Steel Rugged Flex Canvas Multi-norm Double-front Cargo Dungaree");
    expect(shortenGalaxusTitle("Nike Dunk Low")).toBe("Nike Dunk Low");
    expect(shortenGalaxusTitle("x".repeat(130))).toHaveLength(100);
  });
  it("a garment size without a known noun is not a sneaker, a shoe size still is", () => {
    expect(leaf("Lacoste Mon Premier set 3 units", "Lacoste", "3MONTHS")).toBe("Shirts");
    expect(leaf("adidas Gazelle Indoor - Trace Brown", "adidas", "42")).toBe("Sneakers");
  });
});
