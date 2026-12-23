import { describe, expect, it } from "vitest";
import { retireOffSitePages, type RetireShop } from "./retireOffSite";

function shop(products: Array<{ id: string; title: string; vendor: string; productType: string; status: string }>) {
  const drafted: string[] = [];
  const s: RetireShop = {
    async readProducts(ids) {
      return products.filter((p) => ids.includes(p.id));
    },
    async setDraft(id) {
      drafted.push(id);
    },
  };
  return { s, drafted };
}
const q = (ids: string[]) => (async () => ids.map((productId) => ({ productId }))) as never;

const PRODUCTS = [
  { id: "p1", title: "NONAME Câble de raccordement DisplayPort 5,0 m", vendor: "NONAME", productType: "Collectibles", status: "ACTIVE" },
  { id: "p2", title: "NeeDoh Teenie Funky Pups Squishy Fidget Toy Set of 3", vendor: "NeeDoh", productType: "Collectibles", status: "ACTIVE" },
  { id: "p3", title: "ASICS Gel-1130 White Sage Frost", vendor: "ASICS", productType: "Sneakers", status: "ACTIVE" },
  { id: "p4", title: "Happy Plugs Joy – écouteurs sans fil violet", vendor: "Happy Plugs", productType: "Collectibles", status: "DRAFT" },
];

describe("retireOffSitePages", () => {
  it("drafts only active pages the gate refuses (live)", async () => {
    const { s, drafted } = shop(PRODUCTS);
    const r = await retireOffSitePages({ q: q(["p1", "p2", "p3", "p4"]), shop: s, live: true });
    expect(r.offSite.map((p) => p.id)).toEqual(["p1"]);
    expect(drafted).toEqual(["p1"]);
    expect(r.checked).toBe(3);
  });

  it("writes nothing in dry mode or past the cap", async () => {
    const a = shop(PRODUCTS);
    expect((await retireOffSitePages({ q: q(["p1"]), shop: a.s, live: false })).offSite).toHaveLength(1);
    const b = shop(PRODUCTS);
    const r = await retireOffSitePages({ q: q(["p1"]), shop: b.s, live: true, maxDrafts: 0 });
    expect(r.refused).toMatch(/cap/);
    expect(a.drafted.concat(b.drafted)).toEqual([]);
  });
});
