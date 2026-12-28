/**
 * Everything scanned in the shop is kept on the server: the photo first (so an unread tag can be
 * read again later), then one line per photo with the tags, the sizes on the shelf and the verdict.
 * Back-end work (new products, price lists) starts from this log.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PhotoItem } from "./photoVerdict";

const DIR = () => process.env.AUBONNE_SCAN_DIR || path.join(process.cwd(), ".data", "aubonne-scans");

export type ShelfSize = { gtin: string; sizeEu: string | null; level: string | null };
export type ScanEntry = {
  id: string;
  at: string;
  /** `pending`: kept, still being looked up. */
  items: Array<PhotoItem & { retailChf: number | null; shelf: ShelfSize[]; pending?: boolean }>;
  error: string | null;
};

const ID_RE = /^[0-9a-f-]{36}$/;

export async function savePhoto(photo: Buffer): Promise<string> {
  const id = randomUUID();
  await mkdir(path.join(DIR(), "photos"), { recursive: true });
  await writeFile(path.join(DIR(), "photos", `${id}.jpg`), photo);
  return id;
}

export async function readPhoto(id: string): Promise<Buffer | null> {
  if (!ID_RE.test(id)) return null;
  return readFile(path.join(DIR(), "photos", `${id}.jpg`)).catch(() => null);
}

export async function appendScan(entry: ScanEntry): Promise<void> {
  await mkdir(DIR(), { recursive: true });
  await appendFile(path.join(DIR(), "scans.jsonl"), `${JSON.stringify(entry)}\n`);
}

/** Oldest first; a scan written again (completed in the background) replaces itself. A torn line is skipped. */
export async function readScans(): Promise<ScanEntry[]> {
  const text = await readFile(path.join(DIR(), "scans.jsonl"), "utf8").catch(() => "");
  const byId = new Map<string, ScanEntry>();
  for (const line of text.split("\n")) {
    try {
      if (!line) continue;
      const entry = JSON.parse(line) as ScanEntry;
      byId.set(entry.id, entry);
    } catch {
      /* torn line */
    }
  }
  return [...byId.values()];
}

const cell = (v: unknown) => {
  const s = String(v ?? "");
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per style: the latest scan of it wins. */
export function scansCsv(entries: ScanEntry[]): string {
  const latest = new Map<string, { at: string; item: ScanEntry["items"][number] }>();
  for (const e of entries) for (const item of e.items) latest.set(item.styleColor, { at: e.at, item });
  const head = ["date", "code", "nom", "prix_chf", "prix_conseille_chf", "verdict", "tailles_en_rayon", "tailles_a_prendre", "codes_barres"];
  const rows = [...latest.values()].map(({ at, item }) => [
    at,
    item.styleColor,
    item.name,
    item.priceChf,
    item.retailChf,
    item.code,
    item.shelf.filter((s) => s.level && s.level !== "OOS").map((s) => `${s.sizeEu ?? "?"}:${s.level}`).join(" "),
    item.buy.map((s) => s.sizeEu ?? "?").join(" "),
    item.shelf.map((s) => `${s.sizeEu ?? "?"}=${s.gtin}`).join(" "),
  ]);
  return [head, ...rows].map((r) => r.map(cell).join(";")).join("\n");
}
