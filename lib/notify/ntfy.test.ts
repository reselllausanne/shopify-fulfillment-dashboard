import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyNtfy, ntfyConfig } from "./ntfy";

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

  it("posts title, priority and tags, then skips the same dedupe key", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ntfy-"));
    const dedupe = path.join(dir, "dedupe.json");
    const env = { NTFY_TOPIC: "topic-1", NTFY_DEDUPE_FILE: dedupe } as NodeJS.ProcessEnv;
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await notifyNtfy(
        { title: "Carte", message: "refusee", priority: "urgent", tags: ["credit_card"], dedupeKey: "card:1" },
        env
      )
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    expect(init.headers.Title).toBe("Carte");
    expect(init.headers.Priority).toBe("urgent");
    expect(init.headers.Tags).toBe("credit_card");
    expect(init.body).toBe("refusee");
    expect(await notifyNtfy({ title: "Carte", message: "encore", dedupeKey: "card:1" }, env)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
