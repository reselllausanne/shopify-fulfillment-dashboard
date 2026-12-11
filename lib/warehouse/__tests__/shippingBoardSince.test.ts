import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetShippingBoardCache } from "../boardCache";
import { getShippingBoardSince, setShippingSource } from "../shipping";

const conn = { $queryRaw: vi.fn(async () => []) } as never;

describe("shipping board asked with the version a screen shows", () => {
  const list = vi.fn(async () => ({ lines: [], warnings: [], at: "2026-12-11T10:00:00.000Z" }));
  beforeEach(() => {
    resetShippingBoardCache();
    list.mockClear();
    setShippingSource({ list, trackingKeys: (c: string) => [c] });
  });
  afterEach(() => setShippingSource(null));

  it("answers « unchanged » when nothing changed, and builds once for every station", async () => {
    const first = await getShippingBoardSince(conn, {});
    if (!first.available || "unchanged" in first) throw new Error("full board expected");
    expect(first.version).toBeTruthy();
    const again = await getShippingBoardSince(conn, { since: first.version });
    expect(again).toEqual({ available: true, unchanged: true, version: first.version, at: first.at });
    const stale = await getShippingBoardSince(conn, { since: "old" });
    expect("rows" in stale).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
