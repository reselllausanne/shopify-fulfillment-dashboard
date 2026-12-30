import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushHeldNtfy, notifyNtfy, ntfyBody, ntfyConfig } from "./ntfy";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ntfyConfig", () => {
  it("is absent without a topic", () => {
    expect(ntfyConfig({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("defaults the server to ntfy.sh", () => {
    expect(ntfyConfig({ NTFY_TOPIC: "abc" } as NodeJS.ProcessEnv)).toMatchObject({
      server: "https://ntfy.sh",
      topic: "abc",
      token: null,
    });
  });
});

describe("notifyNtfy", () => {
  it("does not call the network when the topic is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await notifyNtfy({ title: "t", message: "m" }, {} as NodeJS.ProcessEnv)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const setup = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ntfy-"));
    return { NTFY_TOPIC: "topic-1", NTFY_DEDUPE_FILE: path.join(dir, "dedupe.json") } as unknown as NodeJS.ProcessEnv;
  };
  const deps = () => ({ wait: async () => undefined });

  it("posts title, priority and tags as JSON, then skips the same dedupe key", async () => {
    const env = await setup();
    const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const d = deps();
    expect(await notifyNtfy({ title: "Pas achetée — l’Express", message: "refusée", priority: "urgent", tags: ["credit_card"], dedupeKey: "card:1" }, env, d)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://ntfy.sh/");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ topic: "topic-1", title: "Pas achetée — l’Express", message: "refusée", priority: 5, tags: ["credit_card"] });
    expect(await notifyNtfy({ title: "Carte", message: "encore", dedupeKey: "card:1" }, env, d)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("daily quota used up: the message waits and leaves once, grouped, when the phone takes it again; never by mail", async () => {
    const env = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429, text: async () => "daily message quota reached" })));
    expect(await notifyNtfy({ title: "Carte refusée", message: "m1", priority: "high", dedupeKey: "a" }, env, deps())).toBe(true);
    expect(await notifyNtfy({ title: "Carte refusée", message: "m1", priority: "high", dedupeKey: "a" }, env, deps())).toBe(false);
    expect(await notifyNtfy({ title: "Rapport", message: "m2" }, env, deps())).toBe(true);
    // Its caller asks again at the next pass: nothing kept, and it knows the message did not leave.
    expect(await notifyNtfy({ title: "À Aubonne", message: "m3", priority: "high", retriedByCaller: true }, env, deps())).toBe(false);
    expect(await flushHeldNtfy(env, deps())).toBe(0);
    const ok = vi.fn(async (_u: string, _i: { body: string }) => ({ ok: true }));
    vi.stubGlobal("fetch", ok);
    expect(await flushHeldNtfy(env, deps())).toBe(2);
    expect(await flushHeldNtfy(env, deps())).toBe(0);
    expect(ok).toHaveBeenCalledTimes(1);
    const body = JSON.parse(ok.mock.calls[0]![1].body);
    expect(body.title).toBe("2 messages arrivés en retard");
    expect(body.message).toContain("Carte refusée : m1");
    expect(body.message).not.toContain("Aubonne");
    err.mockRestore();
  });

  it("tries again on a server error", async () => {
    const env = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => ({ ok: false, status: 503, text: async () => "" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await notifyNtfy({ title: "t", message: "m", dedupeKey: "k", retriedByCaller: true }, env, deps())).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    err.mockRestore();
  });

  it("keeps a long message under the size ntfy accepts", () => {
    const b = ntfyBody("t", { title: "x", message: "é".repeat(5000) });
    expect(Buffer.byteLength(String(b.message), "utf8")).toBeLessThanOrEqual(3800);
  });
});
