import { describe, expect, it } from "vitest";
import { isHostLocalRequest } from "./hostLocalRequest";

const h = (init: Record<string, string>) => new Headers(init);

describe("isHostLocalRequest", () => {
  it("accepts direct loopback calls from host crons", () => {
    expect(isHostLocalRequest(h({ host: "127.0.0.1:3000" }))).toBe(true);
    expect(isHostLocalRequest(h({ host: "localhost:3000" }))).toBe(true);
    expect(isHostLocalRequest(h({ host: "localhost" }))).toBe(true);
    // Next fills X-Forwarded-For from the socket itself: not a signal.
    expect(isHostLocalRequest(h({ host: "127.0.0.1:3000", "x-forwarded-for": "172.18.0.1" }))).toBe(true);
  });

  it("rejects anything that came through nginx, whatever the Host header says", () => {
    expect(isHostLocalRequest(h({ host: "localhost", "x-real-ip": "203.0.113.9" }))).toBe(false);
    expect(isHostLocalRequest(h({ host: "127.0.0.1:3000", "x-real-ip": "127.0.0.1" }))).toBe(false);
  });

  it("rejects public host names", () => {
    expect(isHostLocalRequest(h({ host: "solution.resell-lausanne.ch" }))).toBe(false);
    expect(isHostLocalRequest(h({ host: "localhost.evil.example" }))).toBe(false);
    expect(isHostLocalRequest(h({}))).toBe(false);
  });
});
