import { describe, expect, it } from "vitest";
import { decideCancelRequest, parseCancelRequestFromXml, type CancelLineFacts } from "./cancelRequest";

// Shape of the CANP Galaxus placed in the test folder on 2026-12-15 (addresses left out).
const CANP = `<?xml version='1.0' encoding='utf-8'?>
<CANCELREQUEST xmlns="http://www.opentrans.org/XMLSchema/2.1" version="2.1">
  <CANCELREQUEST_HEADER>
    <CANCELREQUEST_INFO><ORDER_ID>106445643</ORDER_ID><CANCELREQUEST_DATE>2026-12-15T09:26:45</CANCELREQUEST_DATE><LANGUAGE xmlns="http://www.bmecat.org/bmecat/2005">ger</LANGUAGE></CANCELREQUEST_INFO>
  </CANCELREQUEST_HEADER>
  <CANCELREQUEST_ITEM_LIST>
    <CANCELREQUEST_ITEM>
      <LINE_ITEM_ID>1</LINE_ITEM_ID>
      <PRODUCT_ID>
        <SUPPLIER_PID type="supplierProductKey" xmlns="http://www.bmecat.org/bmecat/2005">NER_195751853606</SUPPLIER_PID>
        <INTERNATIONAL_PID type="gtin" xmlns="http://www.bmecat.org/bmecat/2005">00195751853606</INTERNATIONAL_PID>
        <BUYER_PID type="DgProductId" xmlns="http://www.bmecat.org/bmecat/2005">594800</BUYER_PID>
      </PRODUCT_ID>
      <QUANTITY>3</QUANTITY>
      <ORDER_UNIT xmlns="http://www.bmecat.org/bmecat/2005">C62</ORDER_UNIT>
    </CANCELREQUEST_ITEM>
  </CANCELREQUEST_ITEM_LIST>
  <CANCELREQUEST_SUMMARY><TOTAL_ITEM_NUM>3</TOTAL_ITEM_NUM></CANCELREQUEST_SUMMARY>
</CANCELREQUEST>`;

const line = (over: Partial<CancelLineFacts> = {}): CancelLineFacts => ({
  id: "L1",
  lineNumber: 1,
  supplierPid: "NER_195751853606",
  providerKey: "NER_195751853606",
  gtin: "195751853606",
  quantity: 3,
  closedAt: null,
  boughtUnits: 0,
  shippedUnits: 0,
  ...over,
});

describe("parseCancelRequestFromXml", () => {
  it("reads order, language and the requested items with attributes on the PIDs", () => {
    const r = parseCancelRequestFromXml(CANP, "x");
    expect(r.orderId).toBe("106445643");
    expect(r.language).toBe("ger");
    expect(r.requestDate).toBe("2026-12-15T09:26:45");
    expect(r.items).toEqual([
      { lineItemId: 1, supplierPid: "NER_195751853606", gtin: "00195751853606", buyerPid: "594800", quantity: 3 },
    ]);
  });
});

describe("decideCancelRequest", () => {
  const request = parseCancelRequestFromXml(CANP, "x");

  it("accepts and closes a position nothing was bought for", () => {
    const [d] = decideCancelRequest(request, [line()]);
    expect(d).toMatchObject({ lineId: "L1", accepted: true, quantity: 3, action: "close_line", why: "not_bought", comment: null });
  });

  it("refuses in the request's language once a pair is bought, and names shipping first", () => {
    expect(decideCancelRequest(request, [line({ boughtUnits: 1 })])[0]).toMatchObject({ accepted: false, comment: "Bereits beim Lieferanten bestellt", action: "none", why: "bought" });
    expect(decideCancelRequest(request, [line({ boughtUnits: 1, shippedUnits: 1 })])[0]).toMatchObject({ accepted: false, comment: "Bereits versendet", why: "shipped" });
    expect(decideCancelRequest({ ...request, language: "fre" }, [line({ boughtUnits: 2 })])[0].comment).toBe("Déjà commandé chez le fournisseur");
  });

  it("accepts part of a position when fewer units are asked", () => {
    const partial = { ...request, items: [{ ...request.items[0], quantity: 1 }] };
    expect(decideCancelRequest(partial, [line()])[0]).toMatchObject({ accepted: true, quantity: 1, action: "reduce_line" });
  });

  it("matches by GTIN when the supplier key differs, and refuses what it cannot find", () => {
    const [byGtin] = decideCancelRequest(request, [line({ supplierPid: "STX_other", providerKey: "STX_other" })]);
    expect(byGtin.lineId).toBe("L1");
    const [unknown] = decideCancelRequest(request, [line({ supplierPid: "X", providerKey: "X", gtin: "1", lineNumber: 7 })]);
    expect(unknown).toMatchObject({ lineId: null, accepted: false, comment: "Position unbekannt", why: "unknown_position" });
  });

  it("confirms again without touching a position already closed on our side", () => {
    expect(decideCancelRequest(request, [line({ closedAt: new Date() })])[0]).toMatchObject({ accepted: true, action: "none", why: "already_closed" });
  });
});
