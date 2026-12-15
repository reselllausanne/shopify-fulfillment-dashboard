import { describe, expect, it } from "vitest";
import { morningReport, zurichDayHour } from "@/lib/stockxBuyer/morningReport";
import type { JobState } from "@/lib/stockxBuyer/policy";

const NOW = Date.parse("2026-12-15T07:05:00Z"); // 08:05 Zurich
const st = (p: Partial<JobState> & Record<string, unknown>): JobState =>
  ({ key: "k", status: "retry", reason: "x", at: NOW - 3600_000, tries: 1, source: "shopify", ...p }) as JobState;

describe("morningReport", () => {
  it("Zurich day and hour", () => {
    expect(zurichDayHour(NOW)).toEqual({ day: "2026-12-15", hour: 8 });
  });

  it("bought, review by reason, Express waiting, failures", () => {
    const r = morningReport(
      [
        st({ key: "a", status: "bought", reason: "bought", totalChf: 120 }),
        st({ key: "b", status: "bought", reason: "bought", totalChf: 80.4, at: NOW - 30 * 3600_000 }),
        st({ key: "c", status: "needs_review", reason: "prebuy_dedupe", orderRef: "#8063" }),
        st({ key: "d", status: "retry", reason: "proxy_blank", orderRef: "#8200", express: true, createdAt: NOW - 4 * 3600_000 }),
        st({ key: "e", status: "parked", reason: "retry_exhausted:proxy_blank" }),
      ],
      NOW
    );
    expect(r.title).toBe("Buyer : rapport du matin (2 à voir)");
    expect(r.message).toContain("Achetées 24 h : 1 (120 CHF)");
    expect(r.message).toContain("Express en attente > 3 h : 1 — #8200");
    expect(r.message).toContain("prebuy_dedupe ×1 : #8063");
    expect(r.message).toContain("proxy_blank ×2");
  });
});
