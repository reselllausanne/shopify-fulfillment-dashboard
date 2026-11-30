import { readFile } from "node:fs/promises";
import path from "node:path";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

/** Data-volume list. These Galaxus order ids stay in the queue past UNTIL. */
export const UNTIL_INCLUDE_FILE = path.join(BUYER_DIR, "until-include.txt");

/** Pure: digits-only order ids, comma or whitespace separated. */
export function parseUntilInclude(raw: string | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of String(raw ?? "").split(/[\s,]+/)) {
    const id = part.trim();
    if (!/^\d{6,}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export async function readUntilInclude(file = UNTIL_INCLUDE_FILE): Promise<string[]> {
  try {
    return parseUntilInclude(await readFile(file, "utf8"));
  } catch {
    return [];
  }
}
