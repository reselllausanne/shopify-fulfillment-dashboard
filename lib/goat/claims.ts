import fs from "node:fs";
import path from "node:path";
import { zurichParts } from "@/lib/alerts/time";

/**
 * Who is buying which pair on GOAT: one small file per pair, in .data (shared by every container). The StockX buyer reads
 * it right after marking its own attempt and lets the pair go when it is claimed; the GOAT buyer writes it before looking
 * at the StockX buyer's attempts. Each writes first and reads after, so the two can never both go on.
 */
export type ClaimStatus =
  | "busy" // the page is open, nothing sent
  | "paying" // written just before the click: whatever happens next, a payment may have left
  | "paid"
  | "unknown" // the payment left, no clear answer: a person looks
  | "refused"; // nothing paid; the pair is free again, the GOAT buyer comes back to it after REFUSED_MS
export type Claim = { key: string; unitId: string; orderRef: string; title: string; at: number; status: ClaimStatus; goatOrder?: string; chf?: number; reason?: string };

export const REFUSED_MS = 12 * 3_600_000;
/** The card was refused: no purchase at all for this long, then one try tells whether it was topped up. */
export const CARD_PAUSE_MS = 3 * 3_600_000;
/** A page left open by a crash; a purchase takes 1 to 6 minutes. */
export const STALE_MS = 20 * 60_000;

const dir = () => process.env.GOAT_BUYER_DIR || path.join(process.cwd(), ".data", "goat-buyer");
const claimFile = (key: string) => path.join(dir(), "claims", `${key.replace(/[^\w.-]+/g, "_")}.json`);
/** A person's switch. Absent: nothing is bought without a named order. */
export const onFile = () => path.join(dir(), "goat.on");
/** Set when a payment has no clear answer: no more purchase until a person says so. */
export const haltFile = () => path.join(dir(), "goat.halt");

/** Pure: "shopify:12:rebuy:ab:9" → "shopify:12"; "galaxus:<line>:0" stays. */
export const pairKeyOf = (key: string): string => key.split(":").slice(0, key.startsWith("galaxus:") ? 3 : 2).join(":");

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export const writeClaim = (c: Claim): void => write(claimFile(c.key), JSON.stringify(c));
export const dropClaim = (key: string): void => fs.rmSync(claimFile(key), { force: true });

/** "broken": the file is there and unreadable, which counts as claimed. */
export function readClaim(key: string): Claim | "broken" | null {
  let text: string;
  try {
    text = fs.readFileSync(claimFile(pairKeyOf(key)), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "broken";
  }
  try {
    return JSON.parse(text) as Claim;
  } catch {
    return "broken";
  }
}

export function listClaims(): Claim[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir(), "claims")).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(dir(), "claims", n), "utf8")) as Claim];
    } catch {
      return [];
    }
  });
}

/** For the StockX buyer: this pair is being bought, or was bought, on GOAT. */
export function takenByGoat(key: string): boolean {
  const c = readClaim(key);
  return c === "broken" || (c != null && c.status !== "refused");
}

/** Pure: GOAT's refusal is about the card (empty, blocked), not about the pair. */
export const cardRefused = (reason: string | null | undefined): boolean => /insufficient funds|card (was |has been )?declined|payment.{0,40}declined/i.test(reason ?? "");
/** Pure: the card was refused a moment ago. */
export const cardPaused = (claims: Claim[], now: Date): boolean => claims.some((c) => c.status === "refused" && cardRefused(c.reason) && now.getTime() - c.at < CARD_PAUSE_MS);

/** Pure: what today's purchases cost, those without a clear answer included. */
export function spentToday(claims: Claim[], now: Date): number {
  const today = zurichParts(now).ymd;
  return claims.filter((c) => ["paying", "paid", "unknown"].includes(c.status) && zurichParts(new Date(c.at)).ymd === today).reduce((s, c) => s + (c.chf ?? 0), 0);
}

export const isGoatBuyerOn = (): boolean => fs.existsSync(onFile());
export const goatHalt = (): string | null => {
  try {
    return fs.readFileSync(haltFile(), "utf8").trim() || "arrêté";
  } catch {
    return null;
  }
};
export const haltGoat = (why: string): void => write(haltFile(), why);
export const resumeGoat = (): void => fs.rmSync(haltFile(), { force: true });
export const switchGoat = (on: boolean): void => (on ? write(onFile(), new Date().toISOString()) : fs.rmSync(onFile(), { force: true }));

/** One purchase at a time, whoever starts it (the loop or a person). Null: another one is running. */
export async function oneAtATime<T>(fn: () => Promise<T>): Promise<T | null> {
  const lock = path.join(dir(), "goat.lock");
  fs.mkdirSync(dir(), { recursive: true });
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > STALE_MS) fs.rmSync(lock, { force: true });
  } catch {
    // no lock
  }
  try {
    fs.closeSync(fs.openSync(lock, "wx"));
  } catch {
    return null;
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
