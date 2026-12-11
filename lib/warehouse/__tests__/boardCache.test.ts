import { beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_TTL_MS, boardVersion, cachedBoard, invalidateShippingBoard, resetShippingBoardCache } from "../boardCache";

describe("shipping board shared by every station", () => {
  beforeEach(() => resetShippingBoardCache());

  it("builds once for callers within the TTL, and once for callers during a build", async () => {
    let release!: (v: string) => void;
    const build = vi.fn(() => new Promise<string>((r) => (release = r)));
    const a = cachedBoard(build, { now: 0 });
    const b = cachedBoard(build, { now: 10 });
    release("board");
    expect(await a).toBe("board");
    expect(await b).toBe("board");
    expect(await cachedBoard(build, { now: BOARD_TTL_MS - 1 })).toBe("board");
    expect(build).toHaveBeenCalledTimes(1);
    void cachedBoard(build, { now: BOARD_TTL_MS + 1 });
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("a write starts a new generation: the next read builds again", async () => {
    const build = vi.fn(async () => "x");
    await cachedBoard(build, { now: 0 });
    invalidateShippingBoard();
    await cachedBoard(build, { now: 1 });
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("a fresh read never takes a plain cached board, but a plain read takes a fresh one", async () => {
    const build = vi.fn(async (fresh: boolean) => (fresh ? "fresh" : "plain"));
    expect(await cachedBoard(build, { now: 0 })).toBe("plain");
    expect(await cachedBoard(build, { now: 1, fresh: true })).toBe("fresh");
    expect(await cachedBoard(build, { now: 2 })).toBe("fresh");
    expect(await cachedBoard(build, { now: 3, fresh: true })).toBe("fresh");
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("a failed build is not kept", async () => {
    const build = vi.fn().mockRejectedValueOnce(new Error("db")).mockResolvedValueOnce("ok");
    await expect(cachedBoard(build, { now: 0 })).rejects.toThrow("db");
    expect(await cachedBoard(build, { now: 1 })).toBe("ok");
  });

  it("the version changes with the content only", () => {
    expect(boardVersion({ rows: [1] })).toBe(boardVersion({ rows: [1] }));
    expect(boardVersion({ rows: [1] })).not.toBe(boardVersion({ rows: [2] }));
  });
});
