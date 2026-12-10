import { createHash } from "node:crypto";
import { notifyNtfy } from "@/lib/notify/ntfy";
import type { BookDb } from "./book";
import { findRestock, type TodoGroup } from "./todo";

/**
 * The restock notice: articles we keep in stock, sold beyond what the shelves hold. The order manager sees
 * them in "À acheter" on the orders page; with ORDERBOOK_RESTOCK_NTFY=1 the worker also pushes one message
 * (ntfy, NTFY_TOPIC) when the list of articles changes, and at most once a day while it stays the same.
 * Off by default.
 */

export const restockNtfyEnabled = (env: NodeJS.ProcessEnv = process.env) => env.ORDERBOOK_RESTOCK_NTFY === "1";

/** Pure: the push for these articles, or null when nothing is sold beyond the stock. One key per set of articles. */
export function restockMessage(groups: TodoGroup[]): { title: string; message: string; dedupeKey: string } | null {
  const short = groups.filter((g) => g.oversold > 0).sort((a, b) => a.key.localeCompare(b.key));
  if (!short.length) return null;
  const units = short.reduce((n, g) => n + g.oversold, 0);
  const lines = [...short].sort((a, b) => b.oversold - a.oversold).map((g) => `${g.oversold} × ${g.productName}${g.sizeLabel ? ` ${g.sizeLabel}` : ""}`);
  const rest = lines.length - 15;
  const more = rest > 0 ? [`… et ${rest} ${rest > 1 ? "autres articles" : "autre article"}`] : [];
  return {
    title: `Réassort : ${units} unité${units > 1 ? "s" : ""} à commander`,
    message: [...lines.slice(0, 15), ...more].join("\n"),
    dedupeKey: `orderbook-restock:${createHash("sha1").update(short.map((g) => g.key).join("\n")).digest("hex").slice(0, 16)}`,
  };
}

/** One pass: reads the book and the shelves, pushes when there is something new to say. Never throws. */
export async function notifyRestock(db: BookDb, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!restockNtfyEnabled(env)) return false;
  try {
    const push = restockMessage(await findRestock(db));
    if (!push) return false;
    return await notifyNtfy({ ...push, priority: "default", tags: ["package"] }, env);
  } catch (err) {
    console.warn("[orderbook] restock notice failed", err instanceof Error ? err.message : String(err));
    return false;
  }
}
