import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyNtfy, ntfyBody, ntfyConfig } from "./ntfy";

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
  const deps = (mail = vi.fn(async () => true)) => ({ mail, wait: async () => undefined });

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
    expect(d.mail).not.toHaveBeenCalled();
  });

  it("daily quota used up: an important message leaves by mail, once; an ordinary one is reported as not sent", async () => {
    const env = await setup();
    const fetchMock = vi.fn(async () => ({ ok: false, status: 429, text: async () => "daily message quota reached" }));
    vi.stubGlobal("fetch", fetchMock);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const d = deps();
    expect(await notifyNtfy({ title: "À Aubonne", message: "m", priority: "high", dedupeKey: "a" }, env, d)).toBe(true);
    expect(await notifyNtfy({ title: "À Aubonne", message: "m", priority: "high", dedupeKey: "a" }, env, d)).toBe(false);
    expect(await notifyNtfy({ title: "Rapport", message: "m", dedupeKey: "b" }, env, d)).toBe(false);
    expect(d.mail).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("tries again on a server error and never writes the key when nothing left", async () => {
    const env = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async () => ({ ok: false, status: 503, text: async () => "" }));
    vi.stubGlobal("fetch", fetchMock);
    const none = deps(vi.fn(async () => false));
    expect(await notifyNtfy({ title: "t", message: "m", priority: "high", dedupeKey: "k" }, env, none)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const ok = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", ok);
    expect(await notifyNtfy({ title: "t", message: "m", priority: "high", dedupeKey: "k" }, env, none)).toBe(true);
    err.mockRestore();
  });

  it("keeps a long message under the size ntfy accepts", () => {
    const b = ntfyBody("t", { title: "x", message: "é".repeat(5000) });
    expect(Buffer.byteLength(String(b.message), "utf8")).toBeLessThanOrEqual(3800);
  });
});
