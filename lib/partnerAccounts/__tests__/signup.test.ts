import { describe, expect, it } from "vitest";
import { signupOpen, threeLetterCandidates } from "../signup";
import { partnerHasDropshipping, isLockedDropshippingPath } from "@/lib/partnerPortal/dropshipping";

describe("sign-up key candidates", () => {
  it("takes three letters from the name, then varies the last one", () => {
    const c = threeLetterCandidates("Kicks Market Genève", "Jean Dupont");
    expect(c[0]).toBe("KMG");
    expect(c[1]).toBe("KMA");
    expect(new Set(c).size).toBe(c.length);
    expect(c.every((k) => /^[A-Z][A-Z0-9]{2}$/.test(k))).toBe(true);
  });
  it("pads a short name with the contact name", () => {
    expect(threeLetterCandidates("Lu", "Marc")[0]).toBe("LUM");
    expect(threeLetterCandidates("Nerny", "x")[0]).toBe("NER");
  });
  it("is closed without a code", () => {
    expect(signupOpen({} as NodeJS.ProcessEnv)).toBe(false);
    expect(signupOpen({ PARTNER_SIGNUP_CODE: "abc" } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("dropshipping gate", () => {
  it("opens the historical partners by default, others on the env list", () => {
    expect(partnerHasDropshipping("NER", {} as NodeJS.ProcessEnv)).toBe(true);
    expect(partnerHasDropshipping("TONY", {} as NodeJS.ProcessEnv)).toBe(false);
    expect(partnerHasDropshipping("tony", { PARTNER_DROPSHIP_KEYS: "NER, TONY" } as NodeJS.ProcessEnv)).toBe(true);
  });
  it("locks the dropshipping pages but not the access page", () => {
    expect(isLockedDropshippingPath("/partners/orders")).toBe(true);
    expect(isLockedDropshippingPath("/partners/dropshipping")).toBe(true);
    expect(isLockedDropshippingPath("/partners/dropshipping/acces")).toBe(false);
    expect(isLockedDropshippingPath("/partners/stock")).toBe(false);
  });
});
