/**
 * The Luxe pieces stay at the supplier until we sell them: each one exists once and he sells it elsewhere too. Four
 * times a day every piece is read at the supplier (Théo, 29.12: at least every 24 h).
 *   gone there            → stock 0 here, marked by us in `luxe.check`
 *   back there            → stock 1 again, only when that mark says we took it off ourselves (never a piece we sold)
 *   his price moved       → our price follows (cost × rate × margin)
 *   nothing read for 24 h → everything off sale until the next good reading, and the phone rings
 */
import { luxePrice } from "./product";
import { LuxeSessionDead, type Reading } from "./session";

export type Source = { id: number; handle: string; sku: string; costEur: number; location: string; checkedAt: string };
export type Check = { off: "gone" | "blind"; at: string };
export type Piece = { productId: string; itemId: string; variantId: string; sku: string; title: string; stock: number; priceChf: number; source: Source; check: Check | null };

export type Step = { take: "gone" | "blind" } | { putBack: true } | { unmark: true } | { price: number; costEur: number };

/** A supplier price moving less than this is noise (exchange rate); a fall by more than half is a mistake of his. */
const MIN_MOVE = 0.01;
const MAX_FALL = 0.5;
export const PASS_EVERY_MS = 6 * 3_600_000;
export const RETRY_AFTER_MS = 3_600_000;
export const BLIND_AFTER_MS = 24 * 3_600_000;

/** Pure: what one reading changes for one piece. */
export function decide(p: Piece, r: Reading, eurChf: number): Step[] {
  if (!r.open) return p.stock > 0 ? [{ take: "gone" }] : [];
  const steps: Step[] = [];
  const move = (r.eur - p.source.costEur) / p.source.costEur;
  if (Math.abs(move) >= MIN_MOVE && move > -MAX_FALL) steps.push({ price: luxePrice(r.eur, eurChf), costEur: r.eur });
  if (p.check) steps.push(p.stock > 0 ? { unmark: true } : { putBack: true });
  return steps;
}

export type WatchState = { firstTryAt?: string; lastTryAt?: string; lastOkAt?: string; error?: string | null };

/** Pure: a pass is due 6 h after the last good one, 1 h after a failed one. */
export function passDue(now: Date, s: WatchState): boolean {
  const since = (iso?: string) => (iso ? now.getTime() - Date.parse(iso) : Infinity);
  return since(s.lastOkAt) >= PASS_EVERY_MS && since(s.lastTryAt) >= RETRY_AFTER_MS;
}

/** Pure: too long without a good reading to keep selling. */
export function isBlind(now: Date, s: WatchState): boolean {
  const from = s.lastOkAt ?? s.firstTryAt;
  return Boolean(from) && now.getTime() - Date.parse(from!) >= BLIND_AFTER_MS;
}

export type WatchDeps = {
  pieces: () => Promise<Piece[]>;
  read: (handle: string) => Promise<Reading | null>;
  eurChf: () => Promise<number>;
  apply: (p: Piece, step: Step) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
};

export type PassReport = { pieces: number; read: number; gone: string[]; back: string[]; prices: string[]; errors: string[] };

async function applyAll(deps: WatchDeps, p: Piece, steps: Step[], report: PassReport): Promise<void> {
  for (const step of steps) {
    try {
      await deps.apply(p, step);
      if ("take" in step) report.gone.push(p.title);
      if ("putBack" in step) report.back.push(p.title);
      if ("price" in step) report.prices.push(`${p.title} : ${p.priceChf} → ${step.price}`);
    } catch (err) {
      report.errors.push(`${p.title} : ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** One pass over every piece. Throws when the session is dead or when more than a tenth could not be read. */
export async function runPass(deps: WatchDeps): Promise<PassReport> {
  const [pieces, eurChf] = [await deps.pieces(), await deps.eurChf()];
  const report: PassReport = { pieces: pieces.length, read: 0, gone: [], back: [], prices: [], errors: [] };
  let left = pieces;
  for (let round = 0; round < 2 && left.length; round++) {
    const again: Piece[] = [];
    for (const p of left) {
      // About one request per second and a half: a person browsing, not a flood.
      await deps.sleep(1_000 + Math.random() * 1_000);
      const r = await deps.read(p.source.handle);
      if (!r) again.push(p);
      else {
        report.read += 1;
        await applyAll(deps, p, decide(p, r, eurChf), report);
      }
    }
    left = again;
  }
  if (left.length > pieces.length / 10) throw new Error(`${left.length} pièces sur ${pieces.length} illisibles chez le fournisseur`);
  return report;
}

/** Everything off sale: nothing could be read for a day. The next good pass puts back what is still there. */
export async function takeAllOff(deps: Pick<WatchDeps, "pieces" | "apply">): Promise<number> {
  let n = 0;
  for (const p of (await deps.pieces()).filter((x) => x.stock > 0)) {
    await deps.apply(p, { take: "blind" });
    n += 1;
  }
  return n;
}

export { LuxeSessionDead };
