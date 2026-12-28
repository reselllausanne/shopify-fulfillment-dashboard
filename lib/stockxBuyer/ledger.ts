/**
 * Append-only JSONL ledger for the StockX buyer.
 * One line per event. State = reduce(events). A crash can never corrupt past lines,
 * and an `attempt` without a matching result tells us a buy may be in flight.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { BuySource, JobState } from "@/lib/stockxBuyer/policy";

export const BUYER_DIR = process.env.STOCKX_BUYER_DIR || path.join(process.cwd(), ".data", "stockx-buyer");
export const LEDGER_FILE = path.join(BUYER_DIR, "ledger.jsonl");
export const STATUS_FILE = path.join(BUYER_DIR, "status.json");
export const REPORT_FILE = path.join(BUYER_DIR, "report.md");
export const ON_FILE = path.join(BUYER_DIR, "buyer.on");
export const HALT_FILE = path.join(BUYER_DIR, "buyer.halt");
/**
 * A machine that needs the StockX session for itself (scripts/stockx-selfheal.sh) writes this file; it never touches
 * buyer.on, which only a person removes. The pause ends when the file goes, or by itself PAUSE_MAX_MS after its last
 * write: on 2026-12-28 the repair removed buyer.on, a deploy cut it off, and the buyer stayed off for 50 minutes.
 */
export const PAUSE_FILE = path.join(BUYER_DIR, "buyer.pause");
export const PAUSE_MAX_MS = 45 * 60_000;
/** Written by `stop`, removed by `start`: a person switched the buyer off, and why. */
export const OFF_FILE = path.join(BUYER_DIR, "buyer.off.json");
/** Rewritten every minute by the running buyer. */
export const HEARTBEAT_FILE = path.join(BUYER_DIR, "buyer.heartbeat");

export type LedgerEvent =
  | {
      t: number;
      ev: "attempt";
      key: string;
      source: BuySource;
      orderRef: string;
      title: string;
      sizeEU?: string | null;
      slug?: string | null;
      lane?: string | null;
    }
  | { t: number; ev: "state"; state: JobState }
  | { t: number; ev: "release"; key: string; by: string }
  | { t: number; ev: "note"; msg: string };

export async function appendEvent(ev: LedgerEvent, file = LEDGER_FILE): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${JSON.stringify(ev)}\n`, "utf8");
}

export async function readEvents(file = LEDGER_FILE): Promise<LedgerEvent[]> {
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }
  return parseEvents(raw);
}

/** Pure: tolerate a torn last line. */
export function parseEvents(raw: string): LedgerEvent[] {
  const out: LedgerEvent[] = [];
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s) as LedgerEvent);
    } catch {
      /* torn line */
    }
  }
  return out;
}

export type Reduced = {
  states: Map<string, JobState>;
  /** Attempts with no later state event: a buy may have been in flight when we died. */
  inflight: Map<string, Extract<LedgerEvent, { ev: "attempt" }>>;
};

/** Pure: fold events into current state. `release` drops a held/blocked key. */
export function reduceEvents(events: LedgerEvent[]): Reduced {
  const states = new Map<string, JobState>();
  const inflight = new Map<string, Extract<LedgerEvent, { ev: "attempt" }>>();
  for (const e of events) {
    if (e.ev === "attempt") inflight.set(e.key, e);
    else if (e.ev === "state") {
      states.set(e.state.key, e.state);
      inflight.delete(e.state.key);
    } else if (e.ev === "release") {
      states.delete(e.key);
      inflight.delete(e.key);
    }
  }
  return { states, inflight };
}

/**
 * Pure: drop night-buyer entries (`lineId:unit`) that a manual `release galaxus:…` postdates.
 * The CLI deletes the entry itself, but a running supervisor saves its in-memory copy over it.
 */
export function applyManualReleases<T extends { at: number }>(
  night: Record<string, T>,
  events: readonly LedgerEvent[]
): string[] {
  const dropped: string[] = [];
  for (const e of events) {
    if (e.ev !== "release" || e.by !== "manual" || !e.key.startsWith("galaxus:")) continue;
    const k = e.key.slice("galaxus:".length);
    const st = night[k];
    if (st && st.at < e.t) {
      delete night[k];
      dropped.push(k);
    }
  }
  return dropped;
}

export async function loadReduced(file = LEDGER_FILE): Promise<Reduced> {
  return reduceEvents(await readEvents(file));
}

async function exists(f: string): Promise<boolean> {
  return fs.stat(f).then(() => true).catch(() => false);
}

export type BuyerPause = { reason: string; at: number };

/** The pause in force, or null: no file, or one nobody has written for PAUSE_MAX_MS. */
export async function readPause(now = Date.now(), file = PAUSE_FILE): Promise<BuyerPause | null> {
  try {
    const at = (await fs.stat(file)).mtimeMs;
    if (now - at >= PAUSE_MAX_MS) return null;
    return { reason: (await fs.readFile(file, "utf8")).trim() || "pause", at };
  } catch {
    return null;
  }
}

/** Switched on by a person and not paused by a machine. */
export const isOn = async () => (await exists(ON_FILE)) && !(await readPause());
export const isHalted = () => exists(HALT_FILE);

export async function haltBuyer(reason: string): Promise<void> {
  await fs.mkdir(BUYER_DIR, { recursive: true });
  await fs.writeFile(HALT_FILE, `${new Date().toISOString()} ${reason}\n`, "utf8");
}

export async function clearHalt(): Promise<void> {
  await fs.rm(HALT_FILE, { force: true });
}

export async function readHalt(): Promise<string | null> {
  return fs.readFile(HALT_FILE, "utf8").then((s) => s.trim(), () => null);
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 1), "utf8");
  await fs.rename(tmp, file);
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Pure: Markdown report so the user wakes up to one readable page. */
export function renderReport(states: Map<string, JobState>, now = Date.now()): string {
  const rows = [...states.values()];
  const by = (s: string) => rows.filter((r) => r.status === s);
  const line = (r: JobState) =>
    `- ${r.source ?? "?"} ${r.orderRef ?? r.key} ${r.title ? `· ${r.title.slice(0, 60)}` : ""} · ${r.reason}` +
    (r.stockxOrderNumber ? ` · ${r.stockxOrderNumber}` : "") +
    (r.totalChf ? ` · ${r.totalChf} CHF` : "");
  const sections: Array<[string, string]> = [
    ["Bought", "bought"],
    ["Held (GOAT / manual)", "held"],
    ["Needs review", "needs_review"],
    ["Too expensive", "too_expensive"],
    ["Sold out (no sellers)", "no_sellers"],
    ["Parked (retries exhausted)", "parked"],
    ["Retrying", "retry"],
    ["Not on StockX", "not_stockx"],
  ];
  const parts = [`# StockX buyer report\n\nUpdated ${new Date(now).toISOString()}\n`];
  for (const [title, st] of sections) {
    const list = by(st);
    parts.push(`## ${title} (${list.length})\n${list.map(line).join("\n") || "_none_"}\n`);
  }
  return parts.join("\n");
}
