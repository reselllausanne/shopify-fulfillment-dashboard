import { describe, expect, it } from "vitest";
import { awbLookupCandidates } from "@/app/lib/stockxInboundHomeRoutes";
import { looksLikeManualQuery } from "./scanInputGuards";
import { fixSwappedUpsCode } from "./swappedKeyboard";

describe("UPS label read with a US scanner on a Swiss keyboard", () => {
  it("puts Z and Y back", () => {
    expect(fixSwappedUpsCode("1YR1H0146700000001")).toBe("1ZR1H0146700000001");
    expect(fixSwappedUpsCode("1yr1h0146700000001")).toBe("1zr1h0146700000001");
    expect(fixSwappedUpsCode("]C11YZ1Y0146700000001")).toBe("1ZY1Z0146700000001");
  });

  it("leaves every other code as it is", () => {
    for (const code of ["1ZR1H0146700000001", "4056133050135", "1YEEZY", "1883895716", "JJD014600012936884439", "FZ1Y23-001", ""]) {
      expect(fixSwappedUpsCode(code)).toBe(code);
    }
  });

  it("is a scan, not a typed search, and finds the parcel by its real number", () => {
    expect(looksLikeManualQuery("1YR1H0146700000001")).toBe(false);
    expect(looksLikeManualQuery("1YEEZY 350")).toBe(true);
    expect(awbLookupCandidates("1YR1H0146700000001")).toEqual(awbLookupCandidates("1ZR1H0146700000001"));
    expect(awbLookupCandidates("1YR1H0146700000001")).toContain("1ZR1H0146700000001");
  });
});
