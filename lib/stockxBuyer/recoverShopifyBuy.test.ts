import { describe, expect, it } from "vitest";
import { laneOfOrderNumber, pickRecoveredBuy } from "@/lib/stockxBuyer/recoverShopifyBuy";
import type { PrebuyStxHit } from "@/lib/stockxAutoCheckout/prebuyDedupe";

const CLICK = Date.parse("2026-12-14T23:45:00Z");
const hit = (orderNumber: string, at: string): PrebuyStxHit => ({
  account: "galaxus",
  orderNumber,
  purchaseDate: at,
  styleId: "130SP242024F",
  urlKey: null,
  title: "Fear of God Essentials Sweatpants Jet Black",
  sizeEU: null,
  chainId: null,
  orderId: orderNumber,
  amount: 102,
});

describe("pickRecoveredBuy", () => {
  it("#8188: the one buy made after the click is the line's", () => {
    const r = pickRecoveredBuy([hit("03-8J4MRXK3BA", "2026-12-14T23:46:58Z")], CLICK, new Set());
    expect(r).toEqual({ kind: "one", hit: expect.objectContaining({ orderNumber: "03-8J4MRXK3BA" }) });
  });

  it("ignores buys older than the click and numbers already claimed in the batch", () => {
    const hits = [hit("03-OLD0000000", "2026-12-10T10:00:00Z"), hit("03-CLAIMED000", "2026-12-14T23:46:00Z"), hit("03-NEW0000000", "2026-12-14T23:47:00Z")];
    const r = pickRecoveredBuy(hits, CLICK, new Set(["03-CLAIMED000"]));
    expect(r.kind === "one" && r.hit.orderNumber).toBe("03-NEW0000000");
  });

  it("two candidates: never guess", () => {
    const r = pickRecoveredBuy([hit("03-AAAAAAAAAA", "2026-12-14T23:46:00Z"), hit("03-BBBBBBBBBB", "2026-12-14T23:47:00Z")], CLICK, new Set());
    expect(r.kind).toBe("many");
  });

  it("nothing after the click", () => {
    expect(pickRecoveredBuy([], CLICK, new Set()).kind).toBe("none");
  });

  it("lane from the order number", () => {
    expect(laneOfOrderNumber("01-SK79DZY0BK")).toBe("EXPRESS");
    expect(laneOfOrderNumber("03-HBC9W32TPR")).toBe("STANDARD");
  });
});
