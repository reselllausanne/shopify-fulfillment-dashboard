import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
vi.mock("./orderFile", () => ({ loadOrderFiles: vi.fn() }));

import { widgetBaseUrl } from "./gorgiasWidget";

describe("widgetBaseUrl", () => {
  it("adds https:// when the server variable has none: a Gorgias link must be absolute", () => {
    expect(widgetBaseUrl({ NEXT_PUBLIC_BASE_URL: "solutions.resell-lausanne.ch" })).toBe("https://solutions.resell-lausanne.ch");
  });
  it("keeps an address that already has a scheme, without the trailing slash", () => {
    expect(widgetBaseUrl({ NEXT_PUBLIC_BASE_URL: "http://127.0.0.1:3300/" })).toBe("http://127.0.0.1:3300");
    expect(widgetBaseUrl({})).toBe("");
  });
});
