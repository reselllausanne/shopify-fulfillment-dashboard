import fs from "node:fs/promises";
import path from "node:path";

export type NtfyPriority = "min" | "low" | "default" | "high" | "urgent";

export type NtfyMessage = {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  click?: string;
  /** The caller sends it again by itself until it leaves: a refusal returns false and nothing is kept. */
  retriedByCaller?: boolean;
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

const PRIORITY_NUMBER: Record<NtfyPriority, number> = { min: 1, low: 2, default: 3, high: 4, urgent: 5 };
/** ntfy turns a longer message into an attached file. */
const MAX_BYTES = 3_800;

function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let out = text.slice(0, max);
  while (Buffer.byteLength(out, "utf8") > max - 3) out = out.slice(0, -16);
  return `${out.trimEnd()}…`;
}

/** What ntfy receives, as JSON: title and message in UTF-8 (a title sent as a header breaks on « ’ » or « — »). */
export function ntfyBody(topic: string, m: NtfyMessage): Record<string, unknown> {
  return {
    topic,
    title: m.title.slice(0, 200),
    message: clipBytes(m.message, MAX_BYTES),
    priority: PRIORITY_NUMBER[m.priority ?? "default"],
    ...(m.tags?.length ? { tags: m.tags } : {}),
    ...(m.click ? { click: m.click } : {}),
  };
}

export type NtfyDeps = {
  wait: (ms: number) => Promise<void>;
};

const liveDeps: NtfyDeps = {
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Messages the phone could not get yet, one JSON per line, next to the dedupe file. */
type Held = { at: number; title: string; message: string; priority: NtfyPriority; click?: string };
const outboxFile = (cfg: NtfyConfig) => path.join(path.dirname(cfg.dedupeFile), "ntfy-outbox.jsonl");
const HELD_MAX_AGE_MS = 36 * 3_600_000;

async function hold(cfg: NtfyConfig, items: readonly Held[]): Promise<boolean> {
  try {
    await fs.mkdir(path.dirname(outboxFile(cfg)), { recursive: true });
    await fs.appendFile(outboxFile(cfg), items.map((h) => `${JSON.stringify(h)}\n`).join(""), "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Pure: everything that waited, in one message. */
export function heldMessage(items: readonly Held[]): NtfyMessage {
  if (items.length === 1) return { title: items[0]!.title, message: items[0]!.message, priority: items[0]!.priority, ...(items[0]!.click ? { click: items[0]!.click } : {}) };
  const hour = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });
  return {
    title: `${items.length} messages arrivés en retard`,
    message: items.map((h) => `• ${hour.format(new Date(h.at))} ${h.title} : ${h.message.replace(/\s*\n\s*/g, " ").slice(0, 220)}`).join("\n"),
    priority: items.some((h) => h.priority === "urgent" || h.priority === "high") ? "high" : "default",
  };
}

/** Send what waited, as soon as the phone takes messages again. The file is taken away first: a message added meanwhile starts a new one. */
export async function flushHeldNtfy(env: NodeJS.ProcessEnv = process.env, deps: NtfyDeps = liveDeps, now = Date.now()): Promise<number> {
  const cfg = ntfyConfig(env);
  if (!cfg) return 0;
  const taken = `${outboxFile(cfg)}.sending`;
  // A « .sending » left by a stopped process is sent before a new one is taken.
  if (!(await fs.stat(taken).then(() => true, () => false))) {
    if (!(await fs.rename(outboxFile(cfg), taken).then(() => true, () => false))) return 0;
  }
  const items = (await fs.readFile(taken, "utf8").catch(() => ""))
    .split("\n")
    .flatMap((l) => {
      try {
        return l ? [JSON.parse(l) as Held] : [];
      } catch {
        return [];
      }
    })
    .filter((h) => now - h.at < HELD_MAX_AGE_MS);
  if (items.length) {
    const sent = await push(cfg, JSON.stringify(ntfyBody(cfg.topic, heldMessage(items))), deps.wait);
    if (!sent.ok) return 0;
  }
  await fs.unlink(taken).catch(() => undefined);
  return items.length;
}

/** Every 10 minutes, 08:00–22:00 in Zurich, inside the ops background worker. */
export function startHeldNtfyLoop(): void {
  const tick = async () => {
    try {
      const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
      if (h >= 8 && h < 22) {
        const n = await flushHeldNtfy();
        if (n) console.info(`[ntfy] ${n} held message(s) sent`);
      }
    } catch (err) {
      console.error("[ntfy] held messages not sent:", err instanceof Error ? err.message : err);
    } finally {
      setTimeout(() => void tick(), 10 * 60_000).unref?.();
    }
  };
  setTimeout(() => void tick(), 60_000).unref?.();
}

async function push(cfg: NtfyConfig, body: string, wait: NtfyDeps["wait"]): Promise<{ ok: boolean; why: string }> {
  let why = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      const res = await fetch(`${cfg.server}/`, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return { ok: true, why: "" };
      why = `HTTP ${res.status} ${(await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160)}`.trim();
      // A refusal (quota used up, bad request) does not change within seconds.
      if (res.status < 500) return { ok: false, why };
    } catch (err) {
      why = String((err as Error)?.message ?? err).slice(0, 160);
    }
    if (attempt < 3) await wait(attempt * 1_500);
  }
  return { ok: false, why };
}

/**
 * Send one message to the phone. No-op when NTFY_TOPIC is unset. Never throws. Returns true when it left or waits to leave.
 *
 * ntfy.sh gives 250 messages a day per sender address. From 2026-12-21 to 12-28 the Vinted monitor, on the same
 * server, used them all in 90 minutes every evening: every other alert of the day (sold pairs on the Aubonne shelf,
 * orders not bought, morning report) was refused with a 429 and nothing said so. Hence: a refusal is always logged,
 * and the message waits in a file until the phone takes it (flushHeldNtfy). Never by mail (Théo, 2026-12-29).
 */
export async function notifyNtfy(input: NtfyMessage, env: NodeJS.ProcessEnv = process.env, deps: NtfyDeps = liveDeps): Promise<boolean> {
  try {
    const cfg = ntfyConfig(env);
    if (!cfg) return false;
    const ttl = input.dedupeTtlMs ?? NTFY_DEDUPE_TTL_MS;
    if (input.dedupeKey && (await alreadySent(cfg.dedupeFile, input.dedupeKey, ttl))) return false;
    const sent = await push(cfg, JSON.stringify(ntfyBody(cfg.topic, input)), deps.wait);
    if (!sent.ok) {
      console.error(`[ntfy] refused « ${input.title.slice(0, 80)} »: ${sent.why}`);
      if (input.retriedByCaller || input.priority === "min" || input.priority === "low") return false;
      if (!(await hold(cfg, [{ at: Date.now(), title: input.title, message: input.message, priority: input.priority ?? "default", ...(input.click ? { click: input.click } : {}) }]))) return false;
    }
    if (input.dedupeKey) await remember(cfg.dedupeFile, input.dedupeKey);
    return true;
  } catch (err) {
    console.error(`[ntfy] failed « ${input.title?.slice(0, 80)} »: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
    return false;
  }
}
