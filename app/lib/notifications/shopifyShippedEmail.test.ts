import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  event: { id: "ev1", emailedAt: null as Date | null },
  send: vi.fn(),
  eventUpdate: vi.fn(),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: {
    orderMatch: {
      findMany: vi.fn(async () => [
        { id: "m1", shopifyOrderName: "#1", shopifyProductTitle: "Article", shopifyCustomerEmail: "c@example.com" },
      ]),
      update: vi.fn(async () => ({})),
    },
    stockXStatusEvent: {
      // Every caller reads the row before anyone has marked it: the race we guard against.
      upsert: vi.fn(async () => ({ id: "ev1", emailedAt: null })),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.emailedAt === null && h.event.emailedAt) return { count: 0 };
        h.event.emailedAt = data.emailedAt;
        return { count: 1 };
      }),
      update: vi.fn(async (args: any) => {
        h.eventUpdate(args);
        if ("emailedAt" in args.data) h.event.emailedAt = args.data.emailedAt;
        return {};
      }),
    },
  },
}));
vi.mock("@/app/lib/mailer", () => ({ getMailer: () => ({ sendStockXMilestoneEmail: h.send }) }));
vi.mock("@/app/lib/mailer/orderLocale", () => ({ fetchShopifyCustomerLocale: vi.fn(async () => "fr") }));

import { notifyCustomerShippedViaLaPoste } from "./shopifyShippedEmail";

const input = { shopifyOrderId: "gid://shopify/Order/1", trackingNumber: "996012345678901234", trackingCompany: "Swiss Post" };

describe("notifyCustomerShippedViaLaPoste", () => {
  beforeEach(() => {
    h.event.emailedAt = null;
    h.send.mockReset();
    h.eventUpdate.mockReset();
  });

  it("sends one mail when three callers arrive at once for the same parcel", async () => {
    h.send.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true, provider: "postmark", to: "c@example.com" };
    });
    const results = await Promise.all([1, 2, 3].map(() => notifyCustomerShippedViaLaPoste(input)));
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.skipped, 0)).toBe(2);
  });

  it("frees the claim when the mail fails, so a later call sends it", async () => {
    h.send.mockRejectedValueOnce(new Error("postmark down"));
    const first = await notifyCustomerShippedViaLaPoste(input);
    expect(first.ok).toBe(false);
    expect(h.event.emailedAt).toBeNull();
    h.send.mockResolvedValueOnce({ ok: true, provider: "postmark", to: "c@example.com" });
    const second = await notifyCustomerShippedViaLaPoste(input);
    expect(second.sent).toBe(1);
  });
});
