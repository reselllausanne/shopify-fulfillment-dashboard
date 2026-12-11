import { afterEach, describe, expect, it, vi } from "vitest";
import { generateShopifyReturnLabel, resolveShopifyReturnFrankingLicense } from "../label";

// No Swiss Post call, no storage, no disk: only the link given with the return label is checked.
const mocks = vi.hoisted(() => ({
  requestSwissPostLabel: vi.fn(),
  extractSwissPostLabelPayload: vi.fn(),
}));
vi.mock("@/lib/swissPost", () => ({ requestSwissPostLabel: mocks.requestSwissPostLabel }));
vi.mock("@/lib/swissPostHomeLabel", () => ({
  buildSwissPostPayloadToHome: vi.fn(() => ({})),
  extractSwissPostLabelPayload: mocks.extractSwissPostLabelPayload,
}));
vi.mock("@/galaxus/storage/s3Storage", () => ({
  createS3Storage: () => ({ uploadPdf: vi.fn(async (key: string) => ({ storageUrl: `s3://test/${key}` })) }),
}));
vi.mock("node:fs/promises", () => ({
  default: { mkdir: vi.fn(async () => undefined), writeFile: vi.fn(async () => undefined), readFile: vi.fn() },
}));

const ORIGINAL_ENV = {
  SWISS_POST_RETURN_FRANKING_LICENSE: process.env.SWISS_POST_RETURN_FRANKING_LICENSE,
  SWISS_POST_FRANKING_LICENSE: process.env.SWISS_POST_FRANKING_LICENSE,
};

afterEach(() => {
  process.env.SWISS_POST_RETURN_FRANKING_LICENSE = ORIGINAL_ENV.SWISS_POST_RETURN_FRANKING_LICENSE;
  process.env.SWISS_POST_FRANKING_LICENSE = ORIGINAL_ENV.SWISS_POST_FRANKING_LICENSE;
});

describe("resolveShopifyReturnFrankingLicense", () => {
  it("uses explicit override first", () => {
    process.env.SWISS_POST_RETURN_FRANKING_LICENSE = "RET-123";
    process.env.SWISS_POST_FRANKING_LICENSE = "BASE-123";
    expect(resolveShopifyReturnFrankingLicense("OVERRIDE-123")).toBe("OVERRIDE-123");
  });

  it("uses SWISS_POST_RETURN_FRANKING_LICENSE before default", () => {
    process.env.SWISS_POST_RETURN_FRANKING_LICENSE = "RET-123";
    process.env.SWISS_POST_FRANKING_LICENSE = "BASE-123";
    expect(resolveShopifyReturnFrankingLicense()).toBe("RET-123");
  });

  it("falls back to SWISS_POST_FRANKING_LICENSE", () => {
    process.env.SWISS_POST_RETURN_FRANKING_LICENSE = "";
    process.env.SWISS_POST_FRANKING_LICENSE = "BASE-123";
    expect(resolveShopifyReturnFrankingLicense()).toBe("BASE-123");
  });
});

describe("generateShopifyReturnLabel tracking link", () => {
  it("gives the return parcel the public Swiss Post link, not the retired ekp-web page (404)", async () => {
    mocks.requestSwissPostLabel.mockResolvedValue({ ok: true, status: 200, data: {} });
    mocks.extractSwissPostLabelPayload.mockReturnValue({
      base64: "JVBERi0xLjQK",
      extension: "pdf",
      identifier: "label",
      identCode: "99.00.123456.12345678",
    });

    const label = await generateShopifyReturnLabel({ reference: "R-TEST", publicBaseUrl: "https://ops.example.ch/" });

    expect(label.trackingNumber).toBe("99.00.123456.12345678");
    expect(label.trackingUrl).toBe(
      "https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.00.123456.12345678"
    );
  });

  it("gives no link when Swiss Post returns no parcel code", async () => {
    mocks.requestSwissPostLabel.mockResolvedValue({ ok: true, status: 200, data: {} });
    mocks.extractSwissPostLabelPayload.mockReturnValue({
      base64: "JVBERi0xLjQK",
      extension: "pdf",
      identifier: "label",
      identCode: null,
    });

    const label = await generateShopifyReturnLabel({ reference: "R-TEST", publicBaseUrl: "https://ops.example.ch" });

    expect(label.trackingNumber).toBeNull();
    expect(label.trackingUrl).toBeNull();
  });
});
