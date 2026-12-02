import { describe, expect, it } from "vitest";
import { explainLocalGate, gtinSearchVariants } from "../publicationView";

describe("gtinSearchVariants", () => {
  it("returns every zero-padded spelling", () => {
    expect(gtinSearchVariants("0198480965312").sort()).toEqual(
      ["0198480965312", "198480965312", "00198480965312", "0198480965312"].filter((v, i, a) => a.indexOf(v) === i).sort()
    );
    expect(gtinSearchVariants("abc")).toEqual([]);
    expect(gtinSearchVariants("000")).toEqual(["000"]);
  });
  it("covers 14-digit portal padding of a 12-digit key", () => {
    expect(gtinSearchVariants("00000000001007")).toContain("000000001007");
  });
});

describe("explainLocalGate", () => {
  it("shows the audit finding: mod-10 valid but restricted prefix passes our gate, not Galaxus", () => {
    const g = explainLocalGate("000000001007");
    expect(g.structurallyValid).toBe(true);
    expect(g.gs1Restricted).toBe("UNALLOCATED_000000");
    expect(g.verdict).toMatch(/PASSE/);
  });
  it("flags structural failures and clean GTINs", () => {
    expect(explainLocalGate("198480965313").verdict).toMatch(/bloqué/);
    expect(explainLocalGate("198480965312").verdict).toMatch(/passe/);
    expect(explainLocalGate(null).verdict).toBe("GTIN absent");
  });
});
