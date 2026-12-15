import { describe, expect, it, vi } from "vitest";
import { memoizeAsyncWithTtl } from "@/galaxus/exports/ttlMemo";

describe("memoizeAsyncWithTtl", () => {
  it("loads once within the TTL, again after it, and shares the in-flight load", async () => {
    let clock = 0;
    const load = vi.fn(async () => ({ n: load.mock.calls.length }));
    const memo = memoizeAsyncWithTtl(load, () => 1000, () => clock);

    const [a, b] = await Promise.all([memo.get(), memo.get()]);
    expect(a).toBe(b);
    expect(load).toHaveBeenCalledTimes(1);

    clock = 999;
    await memo.get();
    expect(load).toHaveBeenCalledTimes(1);

    clock = 1000;
    await memo.get();
    expect(load).toHaveBeenCalledTimes(2);

    memo.reset();
    await memo.get();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("never caches a failure and is bypassed when the TTL is 0", async () => {
    const failing = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue("ok");
    const memo = memoizeAsyncWithTtl(failing, () => 1000);
    await expect(memo.get()).rejects.toThrow("db down");
    await expect(memo.get()).resolves.toBe("ok");

    const load = vi.fn(async () => 1);
    const off = memoizeAsyncWithTtl(load, () => 0);
    await off.get();
    await off.get();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
