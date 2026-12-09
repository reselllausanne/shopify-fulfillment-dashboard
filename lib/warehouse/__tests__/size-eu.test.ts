import { describe, expect, it } from "vitest";
import { euSizeForSneaker } from "../sizeEu";

describe("euSizeForSneaker", () => {
  it("converts an adidas UK size to EU (Yeezy UK 8.5 = EU 42 2/3)", () => {
    expect(euSizeForSneaker({ brand: "adidas", name: "Adidas Yeezy Boost 350 V2 Onyx", sizeLabel: "UK 8.5" })).toEqual({ sizeEu: "42 2/3", sizeLabel: "EU 42 2/3" });
  });

  it("converts an adidas men's US size using UK = US - 0.5 (KickDB: US 8 = EU 41 1/3, US 10.5 = EU 44 2/3)", () => {
    expect(euSizeForSneaker({ brand: "adidas", name: "adidas Ultra Boost 1.0", sizeLabel: "US 10.5" })).toEqual({ sizeEu: "44 2/3", sizeLabel: "EU 44 2/3" });
    expect(euSizeForSneaker({ brand: "adidas", name: "adidas Superstar Song for the Mute Black", sizeLabel: "US 8" })).toEqual({ sizeEu: "41 1/3", sizeLabel: "EU 41 1/3" });
    expect(euSizeForSneaker({ brand: "adidas", name: "adidas Samba OG", sizeLabel: "US 8.5" })).toEqual({ sizeEu: "42", sizeLabel: "EU 42" });
  });

  it("never converts a Yeezy Foam Runner by the shoe table (US 8 is EU 42 there, not 40 2/3)", () => {
    for (const name of ["adidas Yeezy Foam RNR Stone Salt", "adidas Yeezy Foam RNNR Stone Sage", "adidas Yeezy Foam Runner Onyx"]) {
      expect(euSizeForSneaker({ brand: "adidas", name, sizeLabel: "US 8" })).toBeNull();
    }
  });

  it("converts a Nike / Jordan men's US size", () => {
    expect(euSizeForSneaker({ brand: "Nike", name: "Nike Vomero Plus", sizeLabel: "US 8.5" })).toEqual({ sizeEu: "42", sizeLabel: "EU 42" });
    expect(euSizeForSneaker({ brand: "Jordan", name: "Jordan 1 Retro High OG Bordeaux", sizeLabel: "US 9" })).toEqual({ sizeEu: "42.5", sizeLabel: "EU 42.5" });
  });

  it("keeps the source size when unsure: women's, kids, other brands, unknown sizes", () => {
    expect(euSizeForSneaker({ brand: "Jordan", name: "Jordan 1 Retro High OG Seafoam (Women's)", sizeLabel: "US 12W" })).toBeNull();
    expect(euSizeForSneaker({ brand: "Nike", name: "Nike Dunk High Game Royal (GS)", sizeLabel: "US 5Y" })).toBeNull();
    expect(euSizeForSneaker({ brand: "New Balance", name: "New Balance 9060", sizeLabel: "US 8.5" })).toBeNull();
    expect(euSizeForSneaker({ brand: "Nike", name: "Nike Everyday Elevated Socks", sizeLabel: "38-42" })).toBeNull();
    expect(euSizeForSneaker({ brand: "adidas", name: "adidas Yeezy Slide", sizeLabel: "US 3.5" })).toBeNull();
    expect(euSizeForSneaker({ brand: "adidas", name: "adidas Yeezy Slide Glow Green", sizeLabel: "US 10" })).toBeNull();
  });
});
