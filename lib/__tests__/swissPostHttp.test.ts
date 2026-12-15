import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** node:https replaced by a fake: nothing here reaches the network. */
const requestMock = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ default: { request: requestMock }, request: requestMock }));

import { swissPostHttpsJson } from "@/lib/swissPostHttp";

type FakeResponse = EventEmitter & { statusCode: number; headers: Record<string, string | string[]> };

/** The next request answers `status` with these headers and this body. */
function answer(status: number, headers: Record<string, string | string[]>, body: string) {
  requestMock.mockImplementation((_options: unknown, onResponse: (res: FakeResponse) => void) => {
    const req = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn(), end: vi.fn() });
    req.end.mockImplementation(() => {
      const res = Object.assign(new EventEmitter(), { statusCode: status, headers }) as FakeResponse;
      onResponse(res);
      res.emit("data", Buffer.from(body));
      res.emit("end");
    });
    return req;
  });
}

describe("the Swiss Post HTTP layer", () => {
  beforeEach(() => requestMock.mockReset());

  it("hands up the Retry-After of a 429 as sent", async () => {
    answer(429, { "retry-after": "120", "content-type": "application/problem+json" }, JSON.stringify({ status: 429, detail: "Too Many Requests" }));
    const r = await swissPostHttpsJson({ url: "https://mysb.apis.post.ch/logistics/mailpiece/tracking/business/v1/mailpieces/?mailpieceId=991234561234567890" });
    expect(r).toEqual({ ok: false, status: 429, data: { status: 429, detail: "Too Many Requests" }, retryAfter: "120" });
  });

  it("keeps an HTTP date, the first one when the header comes twice", async () => {
    answer(429, { "retry-after": ["Thu, 10 Dec 2026 09:30:00 GMT", "60"] }, "");
    expect(await swissPostHttpsJson({ url: "https://mysb.apis.post.ch/x" })).toMatchObject({ status: 429, retryAfter: "Thu, 10 Dec 2026 09:30:00 GMT" });
  });

  it("has no Retry-After on an ordinary answer", async () => {
    answer(200, { "content-type": "application/json" }, JSON.stringify({ mailpieces: [] }));
    expect(await swissPostHttpsJson({ url: "https://mysb.apis.post.ch/x" })).toEqual({ ok: true, status: 200, data: { mailpieces: [] }, retryAfter: null });
  });
});
