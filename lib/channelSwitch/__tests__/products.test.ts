import { describe, expect, it } from "vitest";
import { groupProducts, marketState, siteState, type BlockFacts, type ShelfRow } from "../products";

const row = (over: Partial<ShelfRow>): ShelfRow => ({ gtinKey: "1", keys: [over.gtinKey ?? "1"], name: "Nike Dunk Low", owners: [{ owner: "OWN", pairs: 1 }], styleCode: null, imageUrl: null, pageId: null, notFree: null, kickdbId: null, ...over });
const block = (over: Partial<NonNullable<BlockFacts>> = {}): BlockFacts => ({ inForce: true, told: true, at: "2026-12-28T21:00:00Z", by: "admin", error: null, ...over });

describe("one line per product", () => {
  it("ties sizes by page, StockX product or style code, never by name alone when something better is known", () => {
    const list = groupProducts([
      row({ gtinKey: "1", keys: ["1", "11"], pageId: "P1", styleCode: "DD1391-100", owners: [{ owner: "NER", pairs: 2 }] }),
      row({ gtinKey: "2", pageId: "P1", styleCode: "DD1391-100-42" }),
      row({ gtinKey: "3", kickdbId: "K1", styleCode: "dd1391-100" }),
      row({ gtinKey: "4", styleCode: "XX9999-001" }),
      row({ gtinKey: "5", name: "Needoh" }),
      row({ gtinKey: "6", name: "needoh " }),
    ]);
    expect(list.map((p) => p.gtinKeys)).toEqual([["1", "11", "2", "3"], ["5", "6"], ["4"]]);
    expect(list[0]).toMatchObject({ key: "G:1", styleCode: "DD1391-100", pairs: 4, pageIds: ["P1"], kickdbIds: ["K1"], owners: [{ owner: "NER", pairs: 2 }, { owner: "OWN", pairs: 2 }] });
  });
});

describe("what a channel really does", () => {
  const base = { block: null, live: 0, total: 3, leftover: false, reasons: [], none: "absent du dernier envoi" };
  it("on sale, partly on sale, or not and why", () => {
    expect(marketState({ ...base, live: 3 })).toMatchObject({ state: "ON", allowed: true, text: "En vente, 3 tailles" });
    expect(marketState({ ...base, live: 1 }).text).toBe("En vente, 1 sur 3 tailles");
    expect(marketState({ ...base, reasons: ["a", "b", "b"] })).toMatchObject({ state: "NOT", allowed: true, text: "Pas en vente : b" });
    expect(marketState(base).text).toBe("Pas en vente : absent du dernier envoi");
    expect(marketState({ ...base, live: 2, notOurs: "le déposant n'a pas mis de prix" }).text).toBe("En vente par StockX, pas nos paires : le déposant n'a pas mis de prix");
  });

  it("« Retiré » is only said once nothing of the product is left there", () => {
    expect(marketState({ ...base, block: block() })).toMatchObject({ state: "OFF", allowed: false, text: "Retiré le 28.12." });
    expect(marketState({ ...base, block: block({ told: false }) }).state).toBe("MOVING");
    expect(marketState({ ...base, block: block(), leftover: true }).state).toBe("MOVING");
    expect(marketState({ ...base, block: block({ told: false, error: "file pleine" }) }).text).toMatch(/pas encore passé : file pleine/);
    expect(marketState({ ...base, block: block({ inForce: false, told: false }) })).toMatchObject({ state: "MOVING", allowed: true });
  });

  it("the site: Shopify's own answer wins over what we recorded", () => {
    const page = (status: string, url: string | null = null) => [{ id: "P1", status, url }];
    const s = { block: null, without: 0, reasons: [] };
    expect(siteState({ ...s, pages: page("ACTIVE", "https://shop/p") })).toMatchObject({ state: "ON", allowed: true, url: "https://shop/p" });
    expect(siteState({ ...s, block: block(), pages: page("ACTIVE", "https://shop/p") }).state).toBe("ON");
    expect(siteState({ ...s, block: block(), pages: page("DRAFT") })).toMatchObject({ state: "OFF", allowed: false, text: "Retiré le 28.12." });
    expect(siteState({ ...s, pages: page("DRAFT") })).toMatchObject({ allowed: false, text: "Page en brouillon" });
    expect(siteState({ ...s, pages: page("ACTIVE") }).text).toMatch(/pas publiée/);
    expect(siteState({ ...s, pages: [], reasons: ["pointure inconnue"] })).toMatchObject({ state: "NOT", allowed: true, text: "Pas de page : pointure inconnue" });
    expect(siteState({ ...s, without: 1, reasons: ["pointure inconnue"], pages: page("ACTIVE", "u") }).text).toBe("En vente, sauf 1 taille : pointure inconnue");
  });
});
