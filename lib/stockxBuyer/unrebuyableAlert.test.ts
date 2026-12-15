import { describe, expect, it } from "vitest";
import { unrebuyableAlertText, unrebuyableKey } from "@/lib/stockxBuyer/unrebuyableAlert";

describe("unrebuyable cancel alert", () => {
  it("keys a line by StockX number so a repeat does not look new", () => {
    const a = unrebuyableKey({
      source: "galaxus",
      stockxOrderNumber: "03-rf8ygeduc3",
      title: "Run Swift",
      reason: "trop_cher",
    });
    const b = unrebuyableKey({
      source: "galaxus",
      stockxOrderNumber: "03-RF8YGEDUC3",
      title: "other",
      reason: "autre",
    });
    expect(a).toBe(b);
  });

  it("writes one recap with line, old number and reason", () => {
    const { subject, text } = unrebuyableAlertText([
      {
        key: "galaxus:03-RF8YGEDUC3",
        source: "galaxus",
        orderRef: "209037228",
        title: "Nike Run Swift 2",
        stockxOrderNumber: "03-RF8YGEDUC3",
        reason: "trop_cher",
      },
    ]);
    expect(subject).toContain("non rachetable");
    expect(text).toContain("209037228");
    expect(text).toContain("03-RF8YGEDUC3");
    expect(text).toContain("trop_cher");
  });
});
