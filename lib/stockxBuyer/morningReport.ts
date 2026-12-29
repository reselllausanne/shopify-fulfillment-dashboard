/**
 * One phone report every morning (08:00 Zurich): what was bought in the last 24 h, what is
 * blocked and why, which Express customers still wait. The reader answers with what to fix.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";
import type { JobState } from "@/lib/stockxBuyer/policy";

export const MORNING_FILE = path.join(BUYER_DIR, "morning-report.json");
export const MORNING_HOUR = 8;
/** Past noon a morning report no longer helps. */
const MORNING_LAST_HOUR = 12;
const RETRY_MS = 15 * 60_000;
let lastTryAt = 0;
const DAY = 24 * 3600_000;
const EXPRESS_WAIT_MS = 3 * 3600_000;

type Line = JobState & { express?: boolean; createdAt?: number };

/** Zurich calendar day and hour of `now`. */
export function zurichDayHour(now: number): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** Pure: report text from the buyer states. */
export function morningReport(states: Iterable<JobState>, now: number): { title: string; message: string } {
  const all = [...states] as Line[];
  const bought = all.filter((s) => s.status === "bought" && now - s.at < DAY);
  const spent = bought.reduce((n, s) => n + (Number(s.totalChf) || 0), 0);
  const review = all.filter((s) => s.status === "needs_review");
  const express = all.filter(
    (s) => s.express && s.source === "shopify" && s.status !== "bought" && s.status !== "done" && s.status !== "held" &&
      typeof s.createdAt === "number" && now - s.createdAt >= EXPRESS_WAIT_MS
  );
  const failing = new Map<string, number>();
  for (const s of all) {
    if ((s.status === "retry" || s.status === "parked") && now - s.at < DAY) {
      const r = String(s.reason).replace(/^retry_exhausted:/, "");
      failing.set(r, (failing.get(r) ?? 0) + 1);
    }
  }
  const byReason = new Map<string, Line[]>();
  for (const s of review) byReason.set(s.reason, [...(byReason.get(s.reason) ?? []), s]);

  const ref = (s: Line) => s.orderRef ?? s.key;
  const lines = [
    `Achetées 24 h : ${bought.length} (${spent.toFixed(0)} CHF)`,
    express.length
      ? `Express en attente > 3 h : ${express.length} — ${express.slice(0, 6).map(ref).join(", ")}`
      : "Express en attente > 3 h : 0",
    `En revue : ${review.length}`,
    ...[...byReason.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 6)
      .map(([r, ls]) => `  ${r} ×${ls.length} : ${ls.slice(0, 4).map(ref).join(", ")}`),
    failing.size
      ? `Échecs 24 h : ${[...failing.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([r, n]) => `${r} ×${n}`).join(", ")}`
      : "Échecs 24 h : aucun",
  ];
  return { title: `Buyer : rapport du matin (${review.length + express.length} à voir)`, message: lines.join("\n") };
}

/** Sends the report once per Zurich day, from 08:00. Never throws. */
export async function maybeMorningReport(states: Iterable<JobState>, now = Date.now()): Promise<boolean> {
  try {
    const { day, hour } = zurichDayHour(now);
    if (hour < MORNING_HOUR) return false;
    const last = JSON.parse(await fs.readFile(MORNING_FILE, "utf8").catch(() => "{}")) as { day?: string };
    // Only a report that left counts as sent (2026-12-20 → 28: none left, the file said they all had).
    if (last.day === day || hour >= MORNING_LAST_HOUR || now - lastTryAt < RETRY_MS) return false;
    lastTryAt = now;
    const sent = await notifyNtfy({ ...morningReport(states, now), priority: "default", tags: ["sunrise"], retriedByCaller: true, dedupeKey: `morning:${day}` });
    if (sent) await fs.writeFile(MORNING_FILE, JSON.stringify({ day, at: now }), "utf8");
    return sent;
  } catch {
    return false;
  }
}
