import { describe, expect, it, vi } from "vitest";
import { askAgain } from "./again";

const answer = (status: number) => ({ status }) as Response;

describe("askAgain: a request made while the app restarts (label of the Bülach carton lost, 2026-12-30)", () => {
  it("asks again after a 502 or a cut connection, and gives the first real answer", async () => {
    const ask = vi.fn<() => Promise<Response>>().mockResolvedValueOnce(answer(502)).mockRejectedValueOnce(new Error("Failed to fetch")).mockResolvedValueOnce(answer(200));
    expect((await askAgain(ask, [0, 0, 0])).status).toBe(200);
    expect(ask).toHaveBeenCalledTimes(3);
  });
  it("never asks again after an answer of the app, good or bad", async () => {
    for (const status of [200, 404, 409, 500]) {
      const ask = vi.fn(async () => answer(status));
      expect((await askAgain(ask, [0, 0])).status).toBe(status);
      expect(ask).toHaveBeenCalledTimes(1);
    }
  });
  it("gives the last answer when the app does not come back", async () => {
    const ask = vi.fn(async () => answer(502));
    expect((await askAgain(ask, [0, 0])).status).toBe(502);
    expect(ask).toHaveBeenCalledTimes(3);
  });
});
