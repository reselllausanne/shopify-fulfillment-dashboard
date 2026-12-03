import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOX_RULES,
  boxProfileLabel,
  describeRule,
  euSizeOf,
  formatLine,
  parseProfile,
  parseSizeNumber,
  resolveBoxProfile,
  ruleMatches,
  sizeTokensOf,
  type BoxRuleDef,
} from "../boxProfiles";
import { backlogMessage } from "../boxRules";

const rules: BoxRuleDef[] = DEFAULT_BOX_RULES.map((r, i) => ({ id: `r${i}`, ...r }));
const profileOf = (facts: Parameters<typeof resolveBoxProfile>[1]) => resolveBoxProfile(rules, facts, null);

describe("W-50 — size parsing", () => {
  it("reads EU sizes with comma, fraction and prefix", () => {
    expect(parseSizeNumber("42")).toBe(42);
    expect(parseSizeNumber("42,5")).toBe(42.5);
    expect(parseSizeNumber("EU 46")).toBe(46);
    expect(parseSizeNumber("42 2/3")).toBeCloseTo(42.667, 2);
    expect(parseSizeNumber("")).toBeNull();
    expect(parseSizeNumber(null)).toBeNull();
    expect(parseSizeNumber("OS")).toBeNull();
  });

  it("EU size: explicit sizeEu first, a bare label next, US as a flagged approximation, nonsense ignored", () => {
    expect(euSizeOf({ sizeEu: "47 1/3" })).toEqual({ value: expect.closeTo(47.33, 1), approx: false });
    expect(euSizeOf({ sizeLabel: "46" })).toEqual({ value: 46, approx: false });
    expect(euSizeOf({ sizeSystem: "US", sizeLabel: "12" })).toEqual({ value: 46, approx: true });
    expect(euSizeOf({ sizeUs: "13" })).toEqual({ value: 47, approx: true });
    // 9.5 alone is a US size, never an EU one.
    expect(euSizeOf({ sizeSystem: "US", sizeLabel: "9.5" })?.value).toBe(43.5);
    expect(euSizeOf({ sizeEu: "9" })).toBeNull();
    expect(euSizeOf({})).toBeNull();
  });

  it("size tokens are whole letter groups of the label", () => {
    expect([...sizeTokensOf({ sizeLabel: "10.5C" })]).toEqual(["C"]);
    expect([...sizeTokensOf({ sizeLabel: "4Y" })]).toEqual(["Y"]);
    expect([...sizeTokensOf({ sizeLabel: "TD 4C" })].sort()).toEqual(["C", "TD"]);
    expect([...sizeTokensOf({ sizeLabel: "GS" })]).toEqual(["GS"]);
    expect([...sizeTokensOf({ sizeLabel: "M 9 / W 10.5" })].sort()).toEqual(["M", "W"]);
  });
});

describe("W-50 — default rules assign the format the owner described", () => {
  it("EU >= 46 is a large box (EU field, label, US equivalent)", () => {
    expect(profileOf({ brand: "Nike", name: "Dunk Low", sizeEu: "46" }).profile).toBe("LARGE");
    expect(profileOf({ brand: "Nike", name: "Dunk Low", sizeLabel: "48.5" }).profile).toBe("LARGE");
    const us = profileOf({ brand: "Nike", name: "Dunk Low", sizeSystem: "US", sizeLabel: "13" });
    expect(us.profile).toBe("LARGE");
    expect(us.reason).toContain("équivalent US");
    expect(profileOf({ brand: "Nike", name: "Dunk Low", sizeEu: "45.5" }).profile).toBe("STANDARD");
  });

  it("Yeezy is a large box by brand or by name, accents and case ignored", () => {
    expect(profileOf({ brand: "adidas Yeezy", name: "Boost 350 V2", sizeEu: "42" }).profile).toBe("LARGE");
    expect(profileOf({ brand: "adidas", name: "YEEZY Slide", sizeEu: "42" }).profile).toBe("LARGE");
  });

  it("Birkenstock is a small box", () => {
    expect(profileOf({ brand: "Birkenstock", name: "Arizona", sizeEu: "42" }).profile).toBe("SMALL");
    expect(profileOf({ brand: null, name: "Birkenstock Boston", sizeEu: "42" }).profile).toBe("SMALL");
  });

  it("kids: small box for TD / PS / C marks and EU <= 35, never for GS (grade school = normal box)", () => {
    expect(profileOf({ brand: "Nike", name: "Dunk Low", sizeEu: "34" }).profile).toBe("SMALL");
    expect(profileOf({ brand: "Nike", name: "Dunk Low", sizeEu: "35.5" }).profile).toBe("STANDARD");
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "10.5C" }).profile).toBe("SMALL");
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "PS 3" }).profile).toBe("SMALL");
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "TD" }).profile).toBe("SMALL");
    // GS and the generic youth marks are a normal box.
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "GS" }).profile).toBe("STANDARD");
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "5Y" }).profile).toBe("STANDARD");
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "KIDS" }).profile).toBe("STANDARD");
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "JR" }).profile).toBe("STANDARD");
    // An adult label is not a kid: M / W are not kid marks.
    expect(profileOf({ brand: "Jordan", name: "Jordan 1", sizeLabel: "M 9" }).profile).toBe("STANDARD");
  });

  it("the shipped kids rules name exactly TD / PS / C and nothing that catches GS", () => {
    const kids = DEFAULT_BOX_RULES.find((r) => r.seedKey === "kids-label");
    expect(kids?.sizeTokens).toBe("TD,PS,C");
    expect(DEFAULT_BOX_RULES.find((r) => r.seedKey === "eu-le-35")?.sizeEuMax).toBe(35);
    for (const bad of ["GS", "Y", "K", "KIDS", "JR"]) expect(String(kids?.sizeTokens).split(",")).not.toContain(bad);
  });

  // How size labels really look in item data (KickDB: sizeUs "US 4Y" / sizeEu "EU 36"; supplier: raw label; hand entry: bare number).
  const LABELS: [string, Parameters<typeof resolveBoxProfile>[1], string, number | null][] = [
    ["TD 4C", { sizeLabel: "TD 4C" }, "SMALL", 21],
    ["10C", { sizeLabel: "10C" }, "SMALL", 27],
    ["10.5C", { sizeLabel: "10.5C", sizeSystem: "US" }, "SMALL", 27.5],
    ["PS 2Y", { sizeLabel: "PS 2Y" }, "SMALL", 34],
    ["3Y (= EU 35, preschool top)", { sizeLabel: "3Y" }, "SMALL", 35],
    ["PS 3 (bare number)", { sizeLabel: "PS 3" }, "SMALL", 35],
    ["US 2Y (KickDB label)", { sizeLabel: "US 2Y", sizeSystem: "US", sizeUs: "2Y" }, "SMALL", 34],
    ["GS 4Y", { sizeLabel: "GS 4Y" }, "STANDARD", 36],
    ["3.5Y (first GS size)", { sizeLabel: "3.5Y" }, "STANDARD", 35.5],
    ["6.5Y", { sizeLabel: "6.5Y" }, "STANDARD", 38.5],
    ["7Y", { sizeLabel: "7Y" }, "STANDARD", 39],
    ["GS 5 (bare number)", { sizeLabel: "GS 5" }, "STANDARD", 37],
    ["GS alone", { sizeLabel: "GS" }, "STANDARD", null],
    ["EU 28", { sizeLabel: "EU 28" }, "SMALL", 28],
    ["EU 28 in sizeEu", { sizeEu: "28" }, "SMALL", 28],
    ["28 (bare)", { sizeLabel: "28" }, "SMALL", 28],
    ["EU 36", { sizeLabel: "EU 36" }, "STANDARD", 36],
    ["35 (bare, upper bound)", { sizeLabel: "35" }, "SMALL", 35],
    ["35.5 (bare)", { sizeLabel: "35.5" }, "STANDARD", 35.5],
    ["46", { sizeLabel: "46" }, "LARGE", 46],
    ["47.5", { sizeLabel: "47.5" }, "LARGE", 47.5],
    ["US 12 adult", { sizeLabel: "US 12", sizeSystem: "US", sizeUs: "12" }, "LARGE", 46],
    ["US 9.5 adult", { sizeLabel: "US 9.5", sizeSystem: "US", sizeUs: "9.5" }, "STANDARD", 43.5],
    ["M 9 / W 10.5", { sizeLabel: "M 9 / W 10.5" }, "STANDARD", null],
  ];
  it.each(LABELS)("label %s", (_name, size, profile, eu) => {
    expect(profileOf({ brand: "Nike", name: "Air Max", ...size }).profile).toBe(profile);
    expect(euSizeOf(size)?.value ?? null).toBe(eu);
  });

  it("Pokémon / TCG products are OTHER", () => {
    expect(profileOf({ brand: "Pokémon", name: "Booster Display" }).profile).toBe("OTHER");
    expect(profileOf({ brand: "The Pokemon Company", name: "Elite Trainer Box" }).profile).toBe("OTHER");
    expect(profileOf({ brand: null, name: "Pokémon TCG Charizard" }).profile).toBe("OTHER");
  });

  it("missing data never breaks: STANDARD, and the reason says so", () => {
    const r = profileOf({ name: "Modèle inconnu" });
    expect(r).toMatchObject({ profile: "STANDARD", source: "DEFAULT", ruleId: null });
    expect(profileOf({}).profile).toBe("STANDARD");
    // A size rule without a size does not match (no guessing from silence).
    expect(ruleMatches({ id: "x", priority: 1, sizeEuMin: 46, profile: "LARGE" }, { brand: "Nike", name: "X" })).toBe(false);
  });

  it("priority order: lowest first; a kid Yeezy is a small box; a site rule beats a global one at equal priority", () => {
    expect(profileOf({ brand: "adidas Yeezy", name: "Boost 350", sizeLabel: "10C" }).profile).toBe("SMALL");
    const both: BoxRuleDef[] = [
      { id: "g", priority: 5, profile: "LARGE", brandContains: "acme" },
      { id: "s", priority: 5, profile: "SMALL", brandContains: "acme", siteId: "site-1" },
    ];
    expect(resolveBoxProfile(both, { brand: "Acme" }, "site-1").profile).toBe("SMALL");
    expect(resolveBoxProfile(both, { brand: "Acme" }, "site-2").profile).toBe("LARGE");
    expect(resolveBoxProfile([{ id: "i", priority: 1, profile: "LARGE", brandContains: "acme", active: false }], { brand: "Acme" }).profile).toBe("STANDARD");
  });

  it("a rule with no criterion matches nothing (it would otherwise match everything)", () => {
    expect(ruleMatches({ id: "e", priority: 1, profile: "LARGE" }, { brand: "Nike", name: "X" })).toBe(false);
  });

  it("comma alternatives are OR, several criteria are AND", () => {
    const r: BoxRuleDef = { id: "a", priority: 1, profile: "OTHER", brandContains: "lego, playmobil", sizeEuMax: 60 };
    expect(ruleMatches(r, { brand: "LEGO" })).toBe(false); // size criterion without a size
    expect(ruleMatches({ ...r, sizeEuMax: null }, { brand: "Playmobil" })).toBe(true);
  });
});

describe("W-50 — wording", () => {
  it("shows the format and the rule that gave it", () => {
    const r = profileOf({ brand: "Nike", name: "Dunk", sizeEu: "47" });
    expect(formatLine(r)).toBe("Format : Grande boîte (règle : Pointure ≥ 46)");
    expect(formatLine(profileOf({ name: "X" }))).toBe("Format : Standard (aucune règle ne s'applique)");
  });

  it("French names are accepted, ANY only for levels", () => {
    expect(parseProfile("grande", false)).toBe("LARGE");
    expect(parseProfile("Petite", true)).toBe("SMALL");
    expect(parseProfile("autre", false)).toBe("OTHER");
    expect(parseProfile("tous", true)).toBe("ANY");
    expect(parseProfile("ANY", false)).toBeNull();
    expect(parseProfile("très grande !", true)).toBeNull();
    expect(boxProfileLabel("SMALL")).toBe("Petite boîte");
  });

  it("describes a rule in one line", () => {
    expect(describeRule({ id: "x", priority: 1, profile: "LARGE", brandContains: "yeezy", sizeEuMin: 40, sizeEuMax: 50 })).toBe("marque contient « yeezy » et pointure 40 à 50");
  });

  it("backlog message is an actionable sentence, silent when nothing is stuck", () => {
    expect(backlogMessage({ profile: "SMALL", noRoom: 0, levels: 0, otherFormatFree: 5 })).toBeNull();
    expect(backlogMessage({ profile: "SMALL", noRoom: 7, levels: 0, otherFormatFree: 0 })).toBe(
      "Plus aucune place libre sur le site : 7 boîtes « Petite boîte » en attente — libérez un niveau (vente, « Libérer ») ou créez une zone. Un niveau qui paraît plein se marque « Plein » à la main."
    );
    expect(backlogMessage({ profile: "LARGE", noRoom: 1, levels: 2, otherFormatFree: 3 })).toContain("Plus aucune place libre sur le site : 1 boîte « Grande boîte » en attente");
  });
});
