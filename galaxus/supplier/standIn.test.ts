import { describe, expect, it } from "vitest";

import { isStandIn } from "./standIn";

describe("a copy of our own pair under the partner NER", () => {
  it("is known by its price: ours has centimes (site price without VAT), NER's never do", () => {
    expect(isStandIn({ supplierVariantId: "ner:DO6485-600-37.5-37.5", price: "94.31" })).toBe(true);
    expect(isStandIn({ supplierVariantId: "ner:BQ6472-202-37.5-37.5", price: 157 })).toBe(false);
    expect(isStandIn({ supplierVariantId: "stx_1", price: 94.31 })).toBe(false);
    expect(isStandIn({ supplierVariantId: null, price: 94.31 })).toBe(false);
  });
});
