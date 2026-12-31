import { describe, expect, it, vi } from "vitest";

vi.mock("../items", () => ({ findCatalogCandidatesByGtin: vi.fn() }));
import { findCatalogCandidatesByGtin } from "../items";
import { fillMissingItemPictures, pickItemPicture } from "../itemPictures";

const db = (items: { id: string; gtin: string }[], online: unknown, table = true) => {
  const reads: any[] = [items, [{ ok: table }]];
  return {
    $queryRaw: vi.fn(async () => (reads.length ? reads.shift() : online ? [{ images: online }] : [])),
    $executeRaw: vi.fn(async (_sql: { values: unknown[] }) => 1),
  };
};

describe("pictures of articles received without one", () => {
  it("takes the catalogue's picture first, then one found online, never something that is not an address", () => {
    expect(pickItemPicture([null, "", "https://a/x.jpg"], { urls: ["https://b/y.jpg"] })).toBe("https://a/x.jpg");
    expect(pickItemPicture([null], { urls: ["n/a", "https://b/y.jpg"] })).toBe("https://b/y.jpg");
    expect(pickItemPicture([], null)).toBeNull();
  });

  it("fills the empty ones and counts those nobody has a picture for", async () => {
    vi.mocked(findCatalogCandidatesByGtin).mockResolvedValueOnce([{ imageUrl: "https://a/x.jpg" }] as any).mockResolvedValueOnce([]);
    const d = db([{ id: "i1", gtin: "198689493326" }, { id: "i2", gtin: "0123" }], null);
    expect(await fillMissingItemPictures(d as any)).toEqual({ filled: 1, missing: 1 });
    expect(d.$executeRaw).toHaveBeenCalledTimes(1);
    expect(d.$executeRaw.mock.calls[0]![0].values).toEqual(["https://a/x.jpg", "i1"]);
  });

  it("does not read the online finds where their table is absent", async () => {
    vi.mocked(findCatalogCandidatesByGtin).mockResolvedValueOnce([]);
    const d = db([{ id: "i1", gtin: "1" }], { urls: ["https://b/y.jpg"] }, false);
    expect(await fillMissingItemPictures(d as any)).toEqual({ filled: 0, missing: 1 });
    expect(d.$queryRaw).toHaveBeenCalledTimes(2);
  });
});
