import { describe, expect, it } from "vitest";
import { parseHeaderInput, parseIds, parseLineInput, parseLines, parseMoney, parseSupplierInput } from "../input";
import { SupplierOrderError } from "../status";

describe("what a person types", () => {
  it("reads amounts the Swiss way and refuses nonsense", () => {
    expect(parseMoney("12.50", "Prix")).toBe(12.5);
    expect(parseMoney("12,5", "Prix")).toBe(12.5);
    expect(parseMoney("1'250.456", "Prix")).toBe(1250.46);
    expect(parseMoney(7, "Prix")).toBe(7);
    expect(parseMoney("", "Prix")).toBeNull();
    expect(parseMoney(null, "Prix")).toBeNull();
    expect(() => parseMoney("-3", "Prix")).toThrow(/Prix : montant invalide/);
    expect(() => parseMoney("abc", "Frais de port")).toThrow(SupplierOrderError);
  });

  it("needs a model for a new line, one pair unless said, and a whole quantity", () => {
    expect(parseLineInput({ productName: "  Samba   OG ", sizeLabel: " 42 ", unitPrice: "39.9" }, false)).toEqual({
      productName: "Samba OG",
      sizeLabel: "42",
      gtin: null,
      sku: null,
      imageUrl: null,
      quantity: 1,
      unitPrice: 39.9,
      note: null,
    });
    expect(() => parseLineInput({ productName: "" }, false)).toThrow(/Modèle manquant/);
    expect(() => parseLineInput({ productName: "Samba", quantity: 1.5 }, false)).toThrow(/Quantité/);
    expect(() => parseLineInput({ productName: "Samba", gtin: "12AB" }, false)).toThrow(/Code-barres/);
    expect(() => parseLineInput({ productName: "Samba", imageUrl: "javascript:alert(1)" }, false)).toThrow(/Photo/);
  });

  it("changes only the fields sent, and links a customer pair only from the order book", () => {
    expect(parseLineInput({ unitPrice: "45" }, true)).toEqual({ unitPrice: 45 });
    expect(parseLineInput({ orderBookUnitId: null }, true)).toEqual({ orderBookUnitId: null });
    expect(() => parseLineInput({ orderBookUnitId: "abc-123-def" }, true)).toThrow(/Commandes à acheter/);
  });

  it("names the line that is wrong in a list", () => {
    expect(() => parseLines([{ productName: "Samba" }, { productName: "" }])).toThrow(/Ligne 2 : Modèle manquant/);
    expect(parseLines(undefined)).toEqual([]);
  });

  it("checks a new supplier and keeps the defaults", () => {
    expect(parseSupplierInput({ name: "Fournisseur Chine", phone: "+86 138 0013 8000" }, false)).toEqual({
      name: "Fournisseur Chine",
      channel: "WHATSAPP",
      phone: "+86 138 0013 8000",
      email: null,
      website: null,
      currency: "USD",
      leadTimeDays: null,
      shippingFee: null,
      notes: null,
      active: true,
    });
    expect(() => parseSupplierInput({ name: "" }, false)).toThrow(/Nom du fournisseur/);
    expect(() => parseSupplierInput({ name: "X", channel: "FAX" }, false)).toThrow(/Canal/);
    expect(() => parseSupplierInput({ name: "X", currency: "BTC" }, false)).toThrow(/Monnaie/);
    expect(() => parseSupplierInput({ name: "X", phone: "call me" }, false)).toThrow(/Numéro/);
    expect(() => parseSupplierInput({ name: "X", leadTimeDays: "-1" }, false)).toThrow(/Délai/);
    expect(parseSupplierInput({ active: "false" }, true)).toEqual({ active: false });
    expect(parseSupplierInput({ leadTimeDays: "21", currency: "cny" }, true)).toEqual({ leadTimeDays: 21, currency: "CNY" });
  });

  it("reads the order's own fields only when sent", () => {
    expect(parseHeaderInput({ trackingNumber: " LP 123 ", expectedAt: "" })).toEqual({ trackingNumber: "LP 123", expectedAt: null });
    expect(() => parseHeaderInput({ expectedAt: "demain" })).toThrow(/date illisible/);
    expect(parseHeaderInput({})).toEqual({});
  });

  it("keeps clean ids only, once each", () => {
    expect(parseIds(["3f1c2a9e-0000-4000-8000-000000000001", "3f1c2a9e-0000-4000-8000-000000000001", "x", "'; drop"])).toEqual(["3f1c2a9e-0000-4000-8000-000000000001"]);
    expect(() => parseIds("abc")).toThrow(/Liste illisible/);
  });
});
