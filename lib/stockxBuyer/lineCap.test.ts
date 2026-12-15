import { describe, expect, it } from "vitest";
import { lineCapBypassesBlock, parseLineCaps } from "@/lib/stockxBuyer/lineCap";

describe("line caps", () => {
  it("reads a positive cap per Galaxus order and drops junk", () => {
    const caps = parseLineCaps({ "210422089": 260, "999": "nope", "": 10, "0": 0 });
    expect(caps.get("210422089")).toBe(260);
    expect(caps.size).toBe(1);
  });

  it("lets a margin refusal through and keeps a cap refusal blocked", () => {
    expect(lineCapBypassesBlock("too_expensive", "margin_abort", true)).toBe(true);
    expect(lineCapBypassesBlock("too_expensive", "cap", true)).toBe(false);
    expect(lineCapBypassesBlock("too_expensive", "margin_abort", false)).toBe(false);
    expect(lineCapBypassesBlock("needs_review", "payment_declined", true)).toBe(true);
    expect(lineCapBypassesBlock("needs_review", "payment_declined", false)).toBe(false);
  });
});
