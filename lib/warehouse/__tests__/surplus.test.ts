import { describe, expect, it } from "vitest";
import { NO_FACTS, judgeSurplus, surplusOpKey, surplusWords, type SurplusBookHit, type SurplusScanFacts } from "../surplus";

const hit = (o: Partial<SurplusBookHit>): SurplusBookHit => ({ open: false, left: false, cancelled: true, orderRef: "#8045", gtin: "4064037123456", productName: "Dunk Low", sizeLabel: "EU 42", sku: "DD1391-100", supplierRef: "81-ABC", tracking: "1Z999", ...o });
const buy = (o: Partial<NonNullable<SurplusScanFacts["buy"]>>): SurplusScanFacts => ({
  ...NO_FACTS,
  awb: "1Z999",
  buy: { orderRef: "123456789", orderKnown: true, orderCancelled: false, stockxOrderNumber: "81-ABC", awb: "1Z999", gtin: "4064037123456", ...o },
});

describe("judgeSurplus", () => {
  it("is never a surplus while an order in the book is open", () => {
    const v = judgeSurplus("1Z999", { bookHits: [hit({}), hit({ open: true, cancelled: false, orderRef: "#8046" })], facts: NO_FACTS });
    expect(v).toEqual({ surplus: false, why: "OPEN_ORDER", orderRef: "#8046" });
  });

  it("every ordered pair already in a carton: one more box is ours to put in stock, a parcel read twice is not", () => {
    const inside = [hit({ open: true, cancelled: false, packed: true, orderRef: "216922566" }), hit({ left: true, cancelled: false })];
    const v = judgeSurplus("4064037123456", { bookHits: inside, facts: NO_FACTS });
    expect(v).toMatchObject({ surplus: true, reason: "ALL_PACKED", evidence: "BOOK", orderRef: "216922566", needsBarcode: false });
    // The barcode names the model: the order's own purchase and parcel are not this pair's.
    if (v.surplus) expect(v.identity).toMatchObject({ awb: null, stockxOrderNumber: null });
    if (v.surplus) expect(surplusWords(v).title).toMatch(/déjà dans un carton/);
    expect(judgeSurplus("1Z999", { bookHits: inside, facts: NO_FACTS })).toMatchObject({ surplus: false, why: "OPEN_ORDER" });
    // One unit still waits: the pair is for it.
    expect(judgeSurplus("4064037123456", { bookHits: [...inside, hit({ open: true, cancelled: false, orderRef: "#9" })], facts: NO_FACTS })).toEqual({ surplus: false, why: "OPEN_ORDER", orderRef: "#9" });
  });

  it("names a cancelled order from the book", () => {
    const v = judgeSurplus("1Z999", { bookHits: [hit({})], facts: NO_FACTS });
    expect(v.surplus).toBe(true);
    if (!v.surplus) return;
    expect(v.reason).toBe("ORDER_CANCELLED");
    expect(v.evidence).toBe("BOOK");
    expect(v.orderRef).toBe("#8045");
    expect(v.identity).toMatchObject({ gtin: "4064037123456", name: "Dunk Low", size: "EU 42", stockxOrderNumber: "81-ABC", awb: "1Z999" });
    expect(v.needsBarcode).toBe(false);
    expect(surplusWords(v).title).toMatch(/annulée/);
  });

  it("calls a code whose orders all left a double buy", () => {
    const v = judgeSurplus("4064037123456", { bookHits: [hit({ left: true, cancelled: false }), hit({ left: true, cancelled: false, orderRef: "#7000" })], facts: NO_FACTS });
    expect(v.surplus && v.reason).toBe("ALREADY_SHIPPED");
    expect(surplusWords(v as never).title).toMatch(/double/);
  });

  it("asks for the box barcode when nothing knows the GTIN", () => {
    const v = judgeSurplus("1Z999", { bookHits: [hit({ gtin: null })], facts: NO_FACTS });
    expect(v.surplus && v.needsBarcode).toBe(true);
  });

  it("takes the catalogue GTIN of the parcel's SKU and size as a last resort", () => {
    const v = judgeSurplus("1Z999", { bookHits: [hit({ gtin: null })], facts: NO_FACTS, catalogGtin: "4064037999999" });
    expect(v.surplus && v.identity.gtin).toBe("4064037999999");
    expect(v.surplus && v.needsBarcode).toBe(false);
  });

  it("reads a supplier buy whose customer order is cancelled", () => {
    const v = judgeSurplus("1Z999", { bookHits: [], facts: buy({ orderCancelled: true }) });
    expect(v).toMatchObject({ surplus: true, reason: "ORDER_CANCELLED", evidence: "STOCKX", orderRef: "123456789" });
  });

  it("reads a supplier buy with no order behind it", () => {
    const v = judgeSurplus("1Z999", { bookHits: [], facts: buy({ orderKnown: false, orderRef: null }) });
    expect(v).toMatchObject({ surplus: true, reason: "NO_ORDER", evidence: "STOCKX" });
    expect(v.surplus && v.identity.stockxOrderNumber).toBe("81-ABC");
  });

  it("keeps a supplier buy whose order is open for the packing desk", () => {
    expect(judgeSurplus("1Z999", { bookHits: [], facts: buy({}) })).toEqual({ surplus: false, why: "OPEN_ORDER", orderRef: "123456789" });
  });

  it("decides after the live fallback: claimed by an order is not a surplus, unclaimed is", () => {
    const linked = judgeSurplus("1Z999", { bookHits: [], facts: { ...NO_FACTS, live: { stockxOrderNumber: "81-XYZ", claimed: true } } });
    expect(linked).toEqual({ surplus: false, why: "UNKNOWN_CODE" });
    const alone = judgeSurplus("1Z999", { bookHits: [], facts: { ...NO_FACTS, awb: "1Z999", live: { stockxOrderNumber: "81-XYZ", claimed: false } } });
    expect(alone).toMatchObject({ surplus: true, reason: "NO_ORDER", evidence: "STOCKX", needsBarcode: true });
    expect(alone.surplus && alone.identity).toMatchObject({ stockxOrderNumber: "81-XYZ", awb: "1Z999" });
  });

  it("reads an inbound parcel that matched no open line", () => {
    const v = judgeSurplus("1Z999", { bookHits: [], facts: { ...NO_FACTS, inbound: { awb: "1Z999", sku: "DD1391-100", size: "42", productName: "Dunk Low Panda", stockxOrderNumber: "81-PKG", matched: false } } });
    expect(v).toMatchObject({ surplus: true, reason: "NO_ORDER", evidence: "STOCKX", needsBarcode: true });
    expect(v.surplus && v.identity).toMatchObject({ sku: "DD1391-100", size: "42", name: "Dunk Low Panda", stockxOrderNumber: "81-PKG" });
    const matched = judgeSurplus("1Z999", { bookHits: [], facts: { ...NO_FACTS, inbound: { awb: "1Z999", sku: "x", size: null, productName: null, stockxOrderNumber: null, matched: true } } });
    expect(matched.surplus).toBe(false);
  });

  it("uses the engine's barcode orders when the book is silent", () => {
    const facts = (open: boolean): SurplusScanFacts => ({ ...NO_FACTS, barcode: { gtin: "4064037123456", productName: "Dunk Low", orders: [{ orderRef: "#8045", open, cancelled: false }] } });
    expect(judgeSurplus("4064037123456", { bookHits: [], facts: facts(false) })).toMatchObject({ surplus: true, reason: "ALREADY_SHIPPED", orderRef: "#8045" });
    expect(judgeSurplus("4064037123456", { bookHits: [], facts: facts(true) }).surplus).toBe(false);
  });

  it("treats a barcode nothing knows as a pair without an order, and an unknown parcel number as unknown", () => {
    const gtin = judgeSurplus("4064037123456", { bookHits: [], facts: NO_FACTS });
    expect(gtin).toMatchObject({ surplus: true, reason: "NO_ORDER", evidence: "NONE", needsBarcode: false });
    expect(gtin.surplus && gtin.identity.gtin).toBe("4064037123456");
    expect(judgeSurplus("1Z999", { bookHits: [], facts: null })).toEqual({ surplus: false, why: "UNKNOWN_CODE" });
  });
});

describe("surplusOpKey", () => {
  it("is the parcel's: the same key for the same AWB, whatever the retry", () => {
    const k1 = surplusOpKey({ awb: "1Z 999 AA", stockxOrderNumber: "81-ABC" }, () => "random-1");
    const k2 = surplusOpKey({ awb: "1z999aa", stockxOrderNumber: null }, () => "random-2");
    expect(k1).toBe("noorder-awb-1Z999AA");
    expect(k2).toBe(k1);
    expect(k1).toMatch(/^[A-Za-z0-9:_.-]{8,120}$/);
  });

  it("falls back to the supplier order number, then to a fresh key for a bare barcode", () => {
    expect(surplusOpKey({ awb: null, stockxOrderNumber: "81-abc" }, () => "random")).toBe("noorder-stx-81ABC");
    expect(surplusOpKey({ awb: null, stockxOrderNumber: null }, () => "noorder-fresh")).toBe("noorder-fresh");
  });
});
