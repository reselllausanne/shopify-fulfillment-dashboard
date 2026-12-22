import { describe, expect, it } from "vitest";
import "@/lib/warehouseSizeCharts";
import { chartBrandOf, chartSizeEu, cleanSizeLabel, euFromLabel, labelFromKickdbUs, youthChartEu } from "../sizeEu";

describe("EU size from the brand chart (barcode unknown to KickDB)", () => {
  it("reads kids Y and C sizes on the right half of the youth chart", () => {
    expect(chartSizeEu({ name: "Jordan 4 Retro SE Craft Photon Dust (GS)", sizeLabel: "US 3.5Y" })).toBe("35.5");
    expect(chartSizeEu({ name: "Jordan 1 Mid SE French Blue Light Steel (GS)", sizeLabel: "US 7Y" })).toBe("40");
    expect(chartSizeEu({ name: "Jordan 1 Retro High OG UNC Toe (GS)", sizeLabel: "US 4.5Y" })).toBe("36.5");
    expect(chartSizeEu({ name: "Jordan 1 Retro Low OG SP Travis Scott Velvet Brown (TD)", sizeLabel: "US 7C" })).toBe("23.5");
    expect(chartSizeEu({ name: "Jordan 1 Retro Low OG SP Travis Scott Velvet Brown (PS)", sizeLabel: "US 2.5Y" })).toBe("34");
    expect(youthChartEu("nike", "C", "1")).toBe("16");
    expect(youthChartEu("nike", "Y", "1")).toBe("32");
  });
  it("reads a GS name without letter as a Y size", () => {
    expect(chartSizeEu({ name: "Nike Blazer Mid '77 UV Reactive GS", sizeLabel: "US 7" })).toBe("40");
  });
  it("reads women's sizes on the women chart, the rest on the men chart", () => {
    expect(chartSizeEu({ name: "Nike Dunk Low Next Nature Phantom Gold Suede (Women's)", sizeLabel: "US 7.5W" })).toBe("38.5");
    expect(chartSizeEu({ brand: "Hoka", name: "Hoka One One Clifton 10 (Women's)", sizeLabel: "US W 6.5" })).toBe("38");
    expect(chartSizeEu({ name: "Dr. Martens 1461 Mono Smooth Leather Oxford Black", sizeLabel: "US 8" })).toBe("41");
  });
  it("gives nothing for garments, EU labels or unknown brands", () => {
    expect(chartSizeEu({ name: "Fear of God Essentials Hoodie", sizeLabel: "M" })).toBeNull();
    expect(chartSizeEu({ name: "Nike Air Max 1", sizeLabel: "EU 42" })).toBeNull();
    expect(chartSizeEu({ name: "Unknownbrand Runner", sizeLabel: "US 9" })).toBeNull();
  });
  it("finds the brand in the title when the brand field is empty", () => {
    expect(chartBrandOf(null, "Jordan 1 Mid Ice Blue (2022) (GS)")).toBe("air jordan");
    expect(chartBrandOf("", "New Balance 9060 Black White")).toBe("new balance");
  });
});

describe("US size labels", () => {
  it("drops the doubled US prefix KickDB gives garments", () => {
    expect(cleanSizeLabel("US US M")).toBe("M");
    expect(cleanSizeLabel("US US W 6.5")).toBe("US W 6.5");
    expect(cleanSizeLabel("US US")).toBeNull();
    expect(cleanSizeLabel("US 8")).toBe("US 8");
    expect(cleanSizeLabel("EU 42")).toBe("EU 42");
  });
  it("builds a KickDB US label once", () => {
    expect(labelFromKickdbUs("8")).toBe("US 8");
    expect(labelFromKickdbUs("US M")).toBe("M");
    expect(labelFromKickdbUs("US W 6.5")).toBe("US W 6.5");
    expect(labelFromKickdbUs("US")).toBeNull();
    expect(labelFromKickdbUs(null)).toBeNull();
  });
});

describe("EU size already written on the label", () => {
  it("reads plain EU labels", () => {
    expect(euFromLabel("40")).toBe("40");
    expect(euFromLabel("EU 40.5")).toBe("40.5");
    expect(euFromLabel("36 2/3")).toBe("36 2/3");
    expect(euFromLabel("39 1/3")).toBe("39 1/3");
    expect(euFromLabel("38-42")).toBeNull();
    expect(euFromLabel("US 8")).toBeNull();
    expect(euFromLabel("8")).toBeNull();
    expect(euFromLabel("M")).toBeNull();
  });
});
