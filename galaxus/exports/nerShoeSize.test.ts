import { describe, expect, it } from "vitest";
import { galaxusAssortmentBlockReasonForCandidate } from "@/galaxus/exports/assortmentPolicy";
import { buildSpecsRowsFromCandidates } from "@/galaxus/exports/masterSpecsFeed";
import { euSizeFromNerCode, feedSizeOf, nerShoeSizeEu } from "@/galaxus/exports/nerShoeSize";

const candidate = (supplierVariantId: string, sizeRaw: string, supplierBrand: string, supplierProductName: string): any => ({
  providerKey: "NER_4069157033541",
  gtin: "4069157033541",
  sellPriceExVat: 60,
  product: null,
  mapping: { supplierKey: "ner", gtin: "4069157033541", providerKey: "NER_4069157033541", kickdbVariant: null },
  variant: { supplierVariantId, sizeRaw, sizeNormalized: sizeRaw, supplierBrand, supplierProductName, stock: 1, price: "60" },
});
const sentSize = (c: any) => buildSpecsRowsFromCandidates([c]).find((r) => /size/i.test(String(r.SpecificationKey)))?.SpecificationValue ?? null;

describe("NER shoe sizes", () => {
  // Each one is a real article of 30.12.2026.
  it.each([
    ["ner:312839-01-9.5", "9.5", "Puma", "Puma All-Pro NITRO™ 2 basketball shoes", "44"], // went out as 42.5
    ["ner:311985-01-8.5", "8.5", "Puma", "Puma Evospeed Future 6", "42.5"],
    ["ner:408293-04-18.5", "2.5", "Puma", "Puma Rebound Slam Low AC+ trainers", "35"], // the shop's code is wrong
    ["ner:408801-01-12K", "12K", "Puma", "Puma Rebound Slam Mid AC+ trainers", "31"],
    ["ner:KI5811-1.5", "1.5", "adidas", "adidas Terrex AX4R Mid", "33.5"],
    ["ner:KI5832-3823", "5.5", "adidas", "adidas Terrex Trailmaker 2 High Climawarm+ kids hiking shoes", "38.5"],
    ["ner:JQ4158-11.5K", "11.5K", "adidas", "adidas Lightorama Runner", "30"],
    ["ner:00-0000061471-2151-42", "8", "Salewa", "Salewa Puez 2 Mid Powertex hiking boots", "42"], // went out as 40.5
    ["ner:608282-5ZA-4423", "10", "Haglöfs", "Haglöfs Rosson Proof Mid hiking boots", "44.5"],
    ["ner:6010464-600-39", "8", "Under Armour", "Under armour Phade RN 4 running shoes", "39"], // went out as 41
    ["ner:6015037-279-8", "8", "Under Armour", "Under armour Pulse trainers", "39"], // women's model
    ["ner:6011642-001-8", "8", "Under Armour", "Under armour Pulse trainers", "41"], // men's model
    ["ner:3028405-8", "8", "Under Armour", "Under Armour W Charged Bandit TR 3", "39"],
    ["ner:TB0A2PSB7541-38", "7WIDEFIT", "Timberland", "Timberland Premium Clog Shoe Wheat Nubuck", "38"],
    ["ner:XS-R7DTS24M-B036-42-44", "3", "X-Socks", "X-Socks Trail Run Discover Ankle Chaussettes - black/charcoal", "42-44"], // went out as 3
  ])("%s (%s, %s) is on sale in its European size", (code, size, brand, title, eu) => {
    const c = candidate(code, size, brand, title);
    expect(galaxusAssortmentBlockReasonForCandidate(c)).toBeNull();
    expect(sentSize(c)).toBe(eu);
  });

  it("goalkeeper gloves, balls and soles are not shoes", () => {
    for (const [code, size, title] of [
      ["ner:042111-01-9", "9", "Puma Ultra Match Protect RC"],
      ["ner:783546-07-5", "5", "Puma FPF Graphic Replica"],
    ] as const) {
      expect(nerShoeSizeEu({ supplierVariantId: code, sizeRaw: size, brand: "Puma", title })).toBeUndefined();
      expect(galaxusAssortmentBlockReasonForCandidate(candidate(code, size, "Puma", title))).toBe("ner_not_apparel");
    }
    expect(nerShoeSizeEu({ supplierVariantId: "ner:00-0000069161-0900-39", sizeRaw: "6", brand: "Salewa", title: "Salewa Vibram Alpine Approach outsole" })).toBeUndefined();
  });

  it("a number without proof is not on sale and leaves without a size", () => {
    const c = candidate("ner:6017378-001-8", "8", "Under Armour", "Under armour Turbulence 3 Storm running shoes");
    expect(feedSizeOf({ ...c.variant, brand: "Under Armour", title: c.variant.supplierProductName }).unproven).toBe(true);
    expect(galaxusAssortmentBlockReasonForCandidate(c)).toBe("ner_not_apparel");
    expect(sentSize(c)).toBeNull();
  });

  it("leaves everything else as it is", () => {
    const same = (sizeRaw: string, supplierVariantId: string, brand: string, title: string) => expect(feedSizeOf({ sizeRaw, supplierVariantId, brand, title }).size).toBe(sizeRaw);
    same("42", "ner:395205-01-42", "Puma", "Puma Suede XL trainers"); // European already
    same("9", "ner:NB1-9", "New Balance", "New Balance 574 trainers"); // US brand, read as before
    same("8", "ner:GL1-8", "adidas", "adidas Tiro winter gloves"); // gloves
    same("12", "ner:DWA1-38", "Dare2B", "Dare2B Torrek jacket"); // clothes
    same("8.5", "stx_abc", "Puma", "Puma MB.05");
  });

  it("reads the size at the end of the shop's code", () => {
    expect(euSizeFromNerCode("ner:TB0A6A8NW071M-43.5", "9.5")).toBe("43.5");
    expect(euSizeFromNerCode("ner:003046-3912", "6")).toBe("39.5");
    expect(euSizeFromNerCode("ner:MIG1967-N2987-4223", "8.5")).toBe("42 2/3");
    expect(euSizeFromNerCode("ner:311985-01-8.5", "8.5")).toBeNull();
    expect(euSizeFromNerCode("ner:312839-01-10", "10")).toBeNull();
  });
});
