import { describe, expect, it } from "vitest";
import * as mod from "../restockFromReturnLine";

describe("marketplace return helpers", () => {
  it("reads the barcode behind an offer SKU and tells offer kinds apart", () => {
    expect(mod.extractGtinFromOfferSku("STX_0194955123456")).toBe("0194955123456");
    expect(mod.extractGtinFromOfferSku("STX_nope")).toBeNull();
    expect(mod.classifyReturnOffer("stx_123")).toBe("STX");
    expect(mod.classifyReturnOffer("NER_x")).toBe("NER");
    expect(mod.classifyReturnOffer(null)).toBe("OTHER");
  });

  it("no longer restocks or locks anything from a return line (the warehouse desk does)", () => {
    expect("applyReturnRestock" in mod).toBe(false);
    expect("scheduleStxReturnRestockChannelSync" in mod).toBe(false);
    expect("RESTOCK_PRICE_FROM_LAST" in mod).toBe(false);
    expect(mod.RETURN_RESTOCK_MOVED_MESSAGE).toMatch(/warehouse\/returns/);
  });
});
