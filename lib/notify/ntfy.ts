import fs from "node:fs/promises";
import path from "node:path";

export type NtfyPriority = "min" | "low" | "default" | "high" | "urgent";

export type NtfyMessage = {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  click?: string;
  /** Same key is sent once. Omit to always send. */
  dedupeKey?: string;
};

export type NtfyConfig = { server: string; topic: string; token: string | null; dedupeFile: string };

export function ntfyConfig(env: NodeJS.ProcessEnv = process.env): NtfyConfig | null {
  const topic = String(env.NTFY_TOPIC ?? "").trim();
  if (!topic) return null;
  const server = String(env.NTFY_SERVER ?? "https://ntfy.sh").trim().replace(/\/$/, "") || "https://ntfy.sh";
  const token = String(env.NTFY_TOKEN ?? "").trim() || null;
  const dedupeFile =
    String(env.NTFY_DEDUPE_FILE ?? "").trim() ||
    path.join(process.cwd(), ".data", "stockx-buyer", "ntfy-dedupe.json");
  return { server, topic, token, dedupeFile };
}

async function alreadySent(file: string, key: string): Promise<boolean> {
  try {
    const j = JSON.parse(await fs.readFile(file, "utf8")) as { keys?: string[] };
    return Array.isArray(j.keys) && j.keys.includes(key);
  } catch {
    return false;
  }
}

async function remember(file: string, key: string): Promise<void> {
  let keys: string[] = [];
  try {
    const j = JSON.parse(await fs.readFile(file, "utf8")) as { keys?: string[] };
    if (Array.isArray(j.keys)) keys = j.keys;
  } catch {
    keys = [];
  }
  if (!keys.includes(key)) keys.push(key);
  if (keys.length > 400) keys = keys.slice(-400);
  await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => undefined);
  await fs.writeFile(file, JSON.stringify({ keys }), "utf8").catch(() => undefined);
}

/** Push one ntfy message. No-op when NTFY_TOPIC is unset. Never throws. */
export async function notifyNtfy(input: NtfyMessage, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const cfg = ntfyConfig(env);
    if (!cfg) return false;
    if (input.dedupeKey && (await alreadySent(cfg.dedupeFile, input.dedupeKey))) return false;
    const headers: Record<string, string> = {
      Title: input.title.slice(0, 200),
      Priority: input.priority ?? "default",
    };
    if (input.tags?.length) headers.Tags = input.tags.join(",");
    if (input.click) headers.Click = input.click;
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const res = await fetch(`${cfg.server}/${encodeURIComponent(cfg.topic)}`, {
      method: "POST",
      headers,
      body: input.message.slice(0, 3500),
    });
    if (!res.ok) return false;
    if (input.dedupeKey) await remember(cfg.dedupeFile, input.dedupeKey);
    return true;
  } catch {
    return false;
  }
}
