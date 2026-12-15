/**
 * One Postmark recap when a cancelled StockX buy cannot be rebought.
 * Each line is mailed once (file + StockxOrderAlert), then silence.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/app/lib/prisma";
import { sendStockxEmail } from "@/lib/stockxAuthAlert";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

export const UNREBUYABLE_FILE = path.join(BUYER_DIR, "unrebuyable-cancels.json");

export type UnrebuyableCancel = {
  key: string;
  source: "shopify" | "galaxus" | "mail";
  orderRef: string;
  title: string;
  stockxOrderNumber: string;
  reason: string;
};

type FileState = { notified: string[] };

export function unrebuyableKey(row: Pick<UnrebuyableCancel, "source" | "stockxOrderNumber" | "title" | "reason">): string {
  const num = String(row.stockxOrderNumber || "").trim().toUpperCase();
  if (num) return `${row.source}:${num}`;
  const title = String(row.title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 80);
  return `${row.source}:title:${title}:${row.reason}`;
}

export function unrebuyableAlertText(rows: UnrebuyableCancel[]): { subject: string; text: string } {
  const lines = rows.map(
    (r) =>
      `- ${r.source} ${r.orderRef || "?"} — ${r.title || "?"} — ancien n° ${r.stockxOrderNumber || "?"} — ${r.reason}`
  );
  return {
    subject: `[Resell] StockX: ${rows.length} annulation(s) non rachetable(s)`,
    text: [
      "Ces achats StockX sont annules ou rembourses et ne seront pas rachetes automatiquement.",
      "Une ligne n'est listee qu'une fois.",
      "",
      ...lines,
    ].join("\n"),
  };
}

async function readState(): Promise<FileState> {
  try {
    const j = JSON.parse(await fs.readFile(UNREBUYABLE_FILE, "utf8")) as FileState;
    return { notified: Array.isArray(j.notified) ? j.notified : [] };
  } catch {
    return { notified: [] };
  }
}

async function alreadyAlerted(key: string): Promise<boolean> {
  const hit = await prisma.stockxOrderAlert.findFirst({
    where: { scope: "buyer", alertType: "NOT_REBUYABLE", refKey: key },
    select: { id: true },
  });
  return Boolean(hit);
}

/** Email only the lines never notified. Returns how many were newly sent. Never throws. */
export async function noteUnrebuyable(rows: UnrebuyableCancel[]): Promise<number> {
  try {
    const state = await readState();
    const fresh: UnrebuyableCancel[] = [];
    for (const row of rows) {
      const key = row.key || unrebuyableKey(row);
      if (state.notified.includes(key)) continue;
      if (await alreadyAlerted(key)) {
        state.notified.push(key);
        continue;
      }
      fresh.push({ ...row, key });
    }
    if (!fresh.length) {
      await fs.mkdir(path.dirname(UNREBUYABLE_FILE), { recursive: true }).catch(() => undefined);
      await fs.writeFile(UNREBUYABLE_FILE, JSON.stringify(state), "utf8").catch(() => undefined);
      return 0;
    }
    const { subject, text } = unrebuyableAlertText(fresh);
    const sent = await sendStockxEmail(subject, text).catch(() => false);
    await notifyNtfy({
      title: "Annulation non rachetable",
      message: fresh
        .slice(0, 8)
        .map((r) => `${r.orderRef || r.stockxOrderNumber || "?"} ${r.reason}`)
        .join("\n"),
      priority: "default",
      tags: ["x"],
      dedupeKey: `unrebuyable:${fresh.map((r) => r.key).join(",")}`,
    });
    if (!sent) return 0;
    for (const row of fresh) {
      await prisma.stockxOrderAlert
        .create({
          data: {
            scope: "buyer",
            alertType: "NOT_REBUYABLE",
            refKey: row.key,
            orderRef: row.orderRef || null,
            stockxOrderNumber: row.stockxOrderNumber || null,
            productTitle: row.title || null,
            detail: row.reason,
            emailTo: process.env.STOCKX_ALERT_EMAIL || null,
          },
        })
        .catch(() => undefined);
      state.notified.push(row.key);
    }
    await fs.mkdir(path.dirname(UNREBUYABLE_FILE), { recursive: true }).catch(() => undefined);
    await fs.writeFile(UNREBUYABLE_FILE, JSON.stringify(state), "utf8").catch(() => undefined);
    return fresh.length;
  } catch {
    return 0;
  }
}
