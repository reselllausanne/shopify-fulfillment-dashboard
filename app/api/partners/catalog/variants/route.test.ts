import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getPartnerSession: vi.fn(),
  findMany: vi.fn(async (_args: unknown) => [] as unknown[]),
}));

vi.mock("@/app/lib/prisma", () => ({
  prisma: { supplierVariant: { findMany: mocks.findMany }, channelListingState: { findMany: vi.fn(async () => []) } },
}));
vi.mock("@/app/lib/partnerAuth", () => ({ getPartnerSession: mocks.getPartnerSession }));
vi.mock("@/galaxus/supplier/supplierVariantListExtras", () => ({ enrichSupplierVariantsForListing: vi.fn(async () => []) }));
vi.mock("@/galaxus/supplier/gtinReferenceMinPrice", () => ({ loadGtinReferenceMinPrices: vi.fn(async () => new Map()) }));
vi.mock("@/galaxus/ops/feedPipeline", () => ({ requestFeedPush: vi.fn() }));

import { GET } from "./route";

const get = (partnerKey: string, query = "") => {
  mocks.getPartnerSession.mockResolvedValue({ partnerId: "p", partnerKey, role: "partner" });
  return GET(new Request(`http://localhost/api/partners/catalog/variants${query}`) as unknown as NextRequest);
};
const lastWhere = () => (mocks.findMany.mock.calls.at(-1)?.[0] as { where: Record<string, unknown> }).where;

describe("partner catalog: the whole-catalogue privilege belongs to the exact key NER", () => {
  beforeEach(() => vi.clearAllMocks());

  it("NER sees the whole catalogue unless it asks for its own rows", async () => {
    expect((await get("NER")).status).toBe(200);
    expect(lastWhere()).toEqual({});
    await get("NER", "?mine=1");
    expect(lastWhere()).toHaveProperty("OR");
  });

  it.each(["ner", "Ner", "nER", "NER ", "NER_2"])("%j stays scoped to its own rows", async (key) => {
    expect((await get(key)).status).toBe(200);
    expect(lastWhere()).not.toEqual({});
  });
});
