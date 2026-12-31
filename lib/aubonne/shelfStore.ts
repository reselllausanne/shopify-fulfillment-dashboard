/**
 * Sold Galaxus pairs that sit on the Aubonne shelf, waiting for a person to check the store.
 * One record per Galaxus line. The auto buyer leaves a « pending » line alone until someone answers
 * « Pas dispo » (buyer may buy) or « Acheté à Aubonne » (linked, out of the queue), or until the
 * safety cap: 5 days after the order, and always 10 days before the delivery deadline.
 * File: .data/stockx-buyer/aubonne-checks.json (same disk as the buyer, which runs in the web container).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

const DAY_MS = 86_400_000;
export const CHECK_CAP_DAYS = 5;
const DEADLINE_MARGIN_DAYS = 10;
const KEEP_DAYS = 30;
/** A person gets at least this long to answer, counted from the message, not from the order. */
export const ANSWER_DAYS = 2;

export const CHECK_FILE = path.join(BUYER_DIR, "aubonne-checks.json");

export type ShelfCheck = {
  lineId: string;
  status: "pending" | "no" | "yes";
  orderRef: string;
  title: string;
  size: string | null;
  priceChf: number | null;
  orderedAt: string;
  deadline: string | null;
  /** When the record was created. */
  at: string;
  /** GALAXUS (waits for the answer) or SHOPIFY (told once a day; the buyer waits its fixed 3 days). Absent = GALAXUS. */
  channel?: "GALAXUS" | "SHOPIFY";
  /** The first time the phone (or the mail) really got it. Absent = nobody was told yet. */
  notifiedAt?: string | null;
  /** The last reminder that left. */
  remindedAt?: string | null;
  /** Set when the person answered. */
  answeredAt: string | null;
};

export type ShelfChecks = Record<string, ShelfCheck>;

/** Pure: until when the buyer waits on a pending check. Null = it may buy now. */
export function pendingWaitUntil(c: Pick<ShelfCheck, "status" | "orderedAt" | "deadline" | "notifiedAt">, now = Date.now()): Date | null {
  if (c.status !== "pending") return null;
  // Nobody told yet (phone quota used up): the pair waits two days more, so that the message can still leave.
  const cap = new Date(c.orderedAt).getTime() + (CHECK_CAP_DAYS + (c.notifiedAt ? 0 : ANSWER_DAYS)) * DAY_MS;
  const answerBy = c.notifiedAt ? new Date(c.notifiedAt).getTime() + ANSWER_DAYS * DAY_MS : 0;
  const deadline = c.deadline ? new Date(c.deadline).getTime() - DEADLINE_MARGIN_DAYS * DAY_MS : Number.POSITIVE_INFINITY;
  const until = Math.min(Math.max(cap, answerBy), deadline);
  return until > now ? new Date(until) : null;
}

export async function readShelfChecks(file = CHECK_FILE): Promise<ShelfChecks> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as ShelfChecks;
  } catch {
    return {};
  }
}

export async function writeShelfChecks(checks: ShelfChecks, file = CHECK_FILE): Promise<void> {
  const cutoff = Date.now() - KEEP_DAYS * DAY_MS;
  const kept: ShelfChecks = {};
  for (const [k, v] of Object.entries(checks)) if (new Date(v.at).getTime() >= cutoff) kept[k] = v;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(kept, null, 1), "utf8");
  await fs.rename(tmp, file);
}

/** Records the answer for a line. Returns false when the line has no record. */
export async function answerShelfCheck(lineId: string, status: "no" | "yes", file = CHECK_FILE): Promise<boolean> {
  const checks = await readShelfChecks(file);
  const c = checks[lineId];
  if (!c) return false;
  checks[lineId] = { ...c, status, answeredAt: new Date().toISOString() };
  await writeShelfChecks(checks, file);
  return true;
}
