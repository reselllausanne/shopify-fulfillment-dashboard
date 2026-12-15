import { describe, expect, it } from "vitest";
import { buildCancelConfirmationXml, buildSupplierCancelNotificationXml, clampComment } from "./cancel";

const date = new Date("2026-12-15T09:30:00Z");

describe("CANR CANCELCONFIRMATION", () => {
  it("answers one accepted and one refused item in Galaxus' own document", () => {
    const xml = buildCancelConfirmationXml({
      orderId: "106445643",
      date,
      items: [
        { supplierPid: "NER_195751853606", gtin: "195751853606", buyerPid: "594800", quantity: 3, accepted: true },
        { supplierPid: "STX_abc", gtin: "00195751853607", quantity: 1, accepted: false, comment: "Bereits versendet" },
      ],
    });
    expect(xml).toContain('<CANCELCONFIRMATION xmlns:xsd="http://www.w3.org/2001/XMLSchema"');
    expect(xml).toContain('xmlns="http://www.opentrans.org/XMLSchema/2.1" version="2.1"');
    expect(xml).toContain("<CANCELCONFIRMATION_INFO>");
    expect(xml).toContain("<ORDER_ID>106445643</ORDER_ID>");
    expect(xml).toContain("<CANCELCONFIRMATION_DATE>2026-12-15T09:30:00</CANCELCONFIRMATION_DATE>");
    expect(xml).toContain('<SUPPLIER_PID xmlns="http://www.bmecat.org/bmecat/2005">NER_195751853606</SUPPLIER_PID>');
    expect(xml).toContain("<INTERNATIONAL_PID xmlns=\"http://www.bmecat.org/bmecat/2005\">00195751853606</INTERNATIONAL_PID>");
    expect(xml).toContain("<BUYER_PID xmlns=\"http://www.bmecat.org/bmecat/2005\">594800</BUYER_PID>");
    expect(xml).toContain("<QUANTITY>3</QUANTITY>");
    expect(xml).toContain("<REQUESTACCEPTED>true</REQUESTACCEPTED>");
    expect(xml).toContain("<REQUESTACCEPTED>false</REQUESTACCEPTED>");
    expect(xml).toContain("<RESPONSECOMMENT>Bereits versendet</RESPONSECOMMENT>");
    expect(xml).not.toContain("ORDERRESPONSE");
  });

  it("refuses a refusal without comment and clamps comments to 100 characters", () => {
    expect(() =>
      buildCancelConfirmationXml({ orderId: "1", date, items: [{ supplierPid: "A", gtin: null, quantity: 1, accepted: false }] })
    ).toThrow(/RESPONSECOMMENT/);
    expect(clampComment("  a  b ".repeat(40))).toHaveLength(100);
  });
});

describe("EOLN SUPPLIERCANCELNOTIFICATION", () => {
  it("lists the undeliverable items", () => {
    const xml = buildSupplierCancelNotificationXml({
      orderId: "9316271",
      date,
      items: [{ supplierPid: "A375-129", gtin: "9783404175109", buyerPid: "6406567", quantity: 1 }],
    });
    expect(xml).toContain("<SUPPLIERCANCELNOTIFICATION ");
    expect(xml).toContain("<SUPPLIERCANCELNOTIFICATION_DATE>2026-12-15T09:30:00</SUPPLIERCANCELNOTIFICATION_DATE>");
    expect(xml).toContain("<SUPPLIERCANCELNOTIFICATION_ITEM>");
    expect(xml).toContain("<INTERNATIONAL_PID xmlns=\"http://www.bmecat.org/bmecat/2005\">09783404175109</INTERNATIONAL_PID>");
    expect(xml).toContain("<QUANTITY>1</QUANTITY>");
    expect(xml).not.toContain("REQUESTACCEPTED");
  });

  it("refuses an empty notice", () => {
    expect(() => buildSupplierCancelNotificationXml({ orderId: "1", date, items: [] })).toThrow();
  });
});
