import path from "node:path";
import { BUYER_DIR, readJson, writeJsonAtomic } from "@/lib/stockxBuyer/ledger";
import { addPriority, dropPriority } from "@/lib/stockxBuyer/queueFairness";

export const REFUND_PRIORITY_FILE = path.join(BUYER_DIR, "refund-priority.json");

export async function readReleasedPriority(file = REFUND_PRIORITY_FILE): Promise<string[]> {
  const cur = await readJson<unknown>(file, []);
  return Array.isArray(cur) ? cur.filter((k): k is string => typeof k === "string" && k.length > 0) : [];
}

export async function rememberReleased(keys: string[], file = REFUND_PRIORITY_FILE): Promise<void> {
  if (!keys.length) return;
  const cur = await readReleasedPriority(file);
  const next = addPriority(cur, keys);
  if (next.length === cur.length && next.every((k, i) => k === cur[i])) return;
  await writeJsonAtomic(file, next);
}

export async function forgetReleased(key: string, file = REFUND_PRIORITY_FILE): Promise<void> {
  const cur = await readReleasedPriority(file);
  if (!cur.includes(key)) return;
  await writeJsonAtomic(file, dropPriority(cur, key));
}
