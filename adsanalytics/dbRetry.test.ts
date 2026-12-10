import { describe, expect, it, vi } from "vitest";

import { isTransientDbError, withTransientDbRetry } from "./dbRetry";

const closed = Object.assign(new Error("Server has closed the connection."), { code: "P1017" });

describe("dbRetry", () => {
  it("classifies dropped connections as transient, logic errors as not", () => {
    expect(isTransientDbError(closed)).toBe(true);
    expect(isTransientDbError(new Error("terminating connection due to administrator command"))).toBe(true);
    expect(isTransientDbError(Object.assign(new Error("x"), { code: "P2002" }))).toBe(false);
    expect(isTransientDbError(new Error("syntax error at or near"))).toBe(false);
    expect(isTransientDbError(null)).toBe(false);
  });

  it("retries a transient failure then succeeds", async () => {
    const fn = vi.fn().mockRejectedValueOnce(closed).mockRejectedValueOnce(closed).mockResolvedValue(7);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(withTransientDbRetry(fn, { sleep, baseDelayMs: 10 })).resolves.toBe(7);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([10, 20]);
  });

  it("gives up after the attempt budget and rethrows", async () => {
    const fn = vi.fn().mockRejectedValue(closed);
    await expect(
      withTransientDbRetry(fn, { attempts: 3, sleep: async () => {} })
    ).rejects.toBe(closed);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-transient errors", async () => {
    const boom = new Error("syntax error");
    const fn = vi.fn().mockRejectedValue(boom);
    await expect(withTransientDbRetry(fn, { sleep: async () => {} })).rejects.toBe(boom);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
