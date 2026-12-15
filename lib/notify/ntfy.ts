import fs from "node:fs/promises";
import path from "node:path";

export type NtfyPriority = "min" | "low" | "default" | "high" | "urgent";

export type NtfyMessage = {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  click?: string;
  /** Same key is sent once per `dedupeTtlMs` (default 24 h). Omit to always send. */
  dedupeKey?: string;
  /** How long a dedupe key silences the same message. Default 24 h; never forever. */
  dedupeTtlMs?: number;
};

export const NTFY_DEDUPE_TTL_MS = 24 * 3_600_000;
type DedupeEntry = { key: string; at: number };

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

/**
 * Dedupe store: `{ sent: [{ key, at }] }`. The former `{ keys: string[] }` format (no
 * timestamp, deduped forever: a second "cap reached" or "session dead" never rang) is
 * read as expired, so every key sounds again once after the upgrade.
 */
async function readDedupe(file: string): Promise<DedupeEntry[]> {
  try {
    const j = JSON.parse(await fs.readFile(file, "utf8")) as { sent?: unknown };
    if (!Array.isArray(j.sent)) return [];
    return j.sent.filter(
      (e): e is DedupeEntry => Boolean(e) && typeof (e as DedupeEntry).key === "string" && Number.isFinite((e as DedupeEntry).at)
    );
  } catch {
    return [];
  }
}

export function dedupeBlocks(entries: DedupeEntry[], key: string, now: number, ttlMs: number): boolean {
  const hit = entries.find((e) => e.key === key);
  return Boolean(hit) && now - hit!.at < ttlMs;
}

async function alreadySent(file: string, key: string, ttlMs: number): Promise<boolean> {
  return dedupeBlocks(await readDedupe(file), key, Date.now(), ttlMs);
}

async function remember(file: string, key: string): Promise<void> {
  const now = Date.now();
  let sent = (await readDedupe(file)).filter((e) => e.key !== key && now - e.at < 30 * 86_400_000);
  sent.push({ key, at: now });
  if (sent.length > 400) sent = sent.slice(-400);
  await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => undefined);
  await fs.writeFile(file, JSON.stringify({ sent }), "utf8").catch(() => undefined);
}

/** Push one ntfy message. No-op when NTFY_TOPIC is unset. Never throws. */
export async function notifyNtfy(input: NtfyMessage, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const cfg = ntfyConfig(env);
    if (!cfg) return false;
    const ttl = input.dedupeTtlMs ?? NTFY_DEDUPE_TTL_MS;
    if (input.dedupeKey && (await alreadySent(cfg.dedupeFile, input.dedupeKey, ttl))) return false;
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
