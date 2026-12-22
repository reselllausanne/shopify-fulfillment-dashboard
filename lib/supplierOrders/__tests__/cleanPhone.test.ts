import { describe, expect, it } from "vitest";
import { cleanPhone } from "../input";

describe("cleanPhone", () => {
  it("drops the invisible direction marks WhatsApp adds around a copied number", () => {
    expect(cleanPhone("‪+86 180 6079 8289‬")).toBe("+86 180 6079 8289");
    expect(cleanPhone("⁦+41 79 123 45 67⁩")).toBe("+41 79 123 45 67");
  });
  it("turns typographic dashes into plain ones and squeezes spaces", () => {
    expect(cleanPhone("  +86‑180–6079   8289 ")).toBe("+86-180-6079 8289");
    expect(cleanPhone(null)).toBe("");
  });
});
