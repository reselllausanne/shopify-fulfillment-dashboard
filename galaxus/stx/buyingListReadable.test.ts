import { describe, expect, it } from "vitest";
import { STOCKX_PERSISTED_OPERATION_NAME } from "@/app/lib/constants";
import { assertBuyingListReadable } from "./stockxClient";

describe("StockX buying list: an error answer is unreadable, never an empty list", () => {
  it("a retired query (PersistedQueryNotFound) throws instead of reading as 'no orders'", () => {
    expect(() =>
      assertBuyingListReadable({ errors: [{ message: "PersistedQueryNotFound" }] }, "FetchCurrentBids")
    ).toThrow(/FetchCurrentBids: buying list unreadable \(PersistedQueryNotFound\)/);
  });

  it("a logged-out viewer throws too", () => {
    expect(() => assertBuyingListReadable({ data: { viewer: null } }, "GetBuyingTableData")).toThrow(/no viewer/);
  });

  it("a readable list passes, empty or not", () => {
    expect(() => assertBuyingListReadable({ data: { viewer: { buying: { edges: [] } } } }, "x")).not.toThrow();
    expect(() =>
      assertBuyingListReadable({ data: { viewer: { buying: { edges: [{ node: { orderNumber: "01-A" } }] } } } }, "x")
    ).not.toThrow();
    // Partial errors next to real data: the data wins.
    expect(() =>
      assertBuyingListReadable({ data: { viewer: { buying: { edges: [] } } }, errors: [{ message: "x" }] }, "x")
    ).not.toThrow();
  });

  it("the buying list asks StockX for the query its buying page sends today", () => {
    expect(STOCKX_PERSISTED_OPERATION_NAME).toBe("GetBuyingTableData");
  });
});
