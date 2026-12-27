import { classifyScan, unitShortRef } from "@/lib/warehouse/codes";
import type { UnitSummary } from "@/lib/warehouse/types";

/**
 * The queue behind « Remplir un niveau », without React (tested in fillQueueCore.test.ts).
 *
 * Théo, 2026-12-26: « on est censé pouvoir scanner à la chaîne ». A scan is only written down here, at once; a worker
 * sends the scans one by one, in the order they were made. The list is saved on the device after every change, so a
 * reload, a lost connection or a server restart loses nothing. A scan whose answer did not come back is sent again with
 * the same action key (the server replays it, never records it twice). Each pair keeps the level that was open when it
 * was scanned, so the next level can be scanned while the previous pairs are still being sent.
 */

export type UnitBrief = Pick<UnitSummary, "id" | "shortRef" | "itemName" | "itemBrand" | "itemSizeLabel" | "itemImageUrl">;

export type FillItem = {
  /** Also the action key of the move: the same on every retry. */
  key: string;
  code: string;
  kind: "LEVEL" | "PAIR";
  /** Read from the pair label itself; null when the code needs the server to say what it is. */
  unitId: string | null;
  /** LEVEL: its code. PAIR: the level open when the pair was scanned. */
  levelCode: string | null;
  status: "waiting" | "sending" | "ok" | "error";
  text: string;
  shortRef: string | null;
  unit: UnitBrief | null;
  levelShort: string | null;
  at: number;
};

export type FillState = { items: FillItem[]; levelCode: string | null };
export type EnqueueAnswer = { tone: "ok" | "warn" | "error" | "info"; message: string; detail?: string };
/** What an error means for the queue: try the same scan again later, stop until the operator acts, or refuse this scan. */
export type ErrorVerdict = "retry" | "stop" | "refuse";

export type FillDeps = {
  send(item: FillItem): Promise<Partial<FillItem>>;
  judge(err: unknown): ErrorVerdict;
  save(state: FillState): void;
  changed(): void;
  failed(item: FillItem): void;
  newKey(): string;
  sleep(ms: number): Promise<void>;
  now(): number;
};

const KEEP_DONE = 300;
const MAX_BACKOFF_MS = 15_000;

const isOpen = (i: FillItem) => i.status === "waiting" || i.status === "sending";

/** A saved list, as the next page reads it: a scan cut off while sending is waiting again. */
export function restore(raw: string | null): FillState {
  if (!raw) return { items: [], levelCode: null };
  try {
    const parsed = JSON.parse(raw) as FillState;
    const items = Array.isArray(parsed.items) ? parsed.items.map((i) => (i.status === "sending" ? { ...i, status: "waiting" as const } : i)) : [];
    return { items, levelCode: typeof parsed.levelCode === "string" ? parsed.levelCode : null };
  } catch {
    return { items: [], levelCode: null };
  }
}

export class FillQueueCore {
  items: FillItem[];
  levelCode: string | null;
  offline: string | null = null;
  stopped: string | null = null;
  private running = false;

  constructor(
    private deps: FillDeps,
    initial: FillState = { items: [], levelCode: null }
  ) {
    this.items = initial.items;
    this.levelCode = initial.levelCode;
  }

  get counts() {
    return {
      waiting: this.items.filter(isOpen).length,
      ok: this.items.filter((i) => i.status === "ok" && i.kind === "PAIR").length,
      errors: this.items.filter((i) => i.status === "error").length,
    };
  }

  private commit(items: FillItem[], levelCode: string | null = this.levelCode) {
    const open = items.filter(isOpen).length;
    this.items = items.length > KEEP_DONE + open ? items.filter((i, n) => isOpen(i) || n >= items.length - KEEP_DONE) : items;
    this.levelCode = levelCode;
    this.deps.save({ items: this.items, levelCode });
    this.deps.changed();
  }

  private patch(key: string, change: Partial<FillItem>) {
    this.commit(this.items.map((i) => (i.key === key ? { ...i, ...change } : i)));
  }

  /** Writes the scan down (instant) and says what to tell the operator now. */
  enqueue(code: string): EnqueueAnswer {
    const cls = classifyScan(code);
    const base = { key: this.deps.newKey(), status: "waiting" as const, text: "en attente", unit: null, levelShort: null, at: this.deps.now() };
    switch (cls.kind) {
      case "EMPTY":
        return { tone: "info", message: "" };
      case "LOCATION":
        this.commit([...this.items, { ...base, code: cls.code, kind: "LEVEL", unitId: null, levelCode: cls.code, shortRef: null }], cls.code);
        return { tone: "ok", message: `Niveau ${cls.code} : scannez les paires posées dessus, à la suite.` };
      case "GTIN":
        return { tone: "error", message: "Scannez l'étiquette de la paire (QR), pas le code-barres de la boîte.", detail: "Le code-barres ne désigne pas une paire précise." };
      default: {
        if (!this.levelCode) return { tone: "error", message: "Scannez d'abord l'étiquette du niveau, une seule fois.", detail: "Ensuite chaque paire posée dessus, à la suite." };
        const unitId = cls.kind === "UNIT_LABEL" ? cls.unitId : null;
        const shortRef = unitId ? unitShortRef(unitId) : null;
        this.commit([...this.items, { ...base, code: cls.kind === "UNIT_LABEL" ? cls.code : code, kind: "PAIR", unitId, levelCode: this.levelCode, shortRef }]);
        const waiting = this.counts.waiting;
        return { tone: "ok", message: `${shortRef ?? "Paire"} notée${waiting > 1 ? ` · ${waiting} en cours d'envoi` : ""}` };
      }
    }
  }

  /** The list saved by a previous page, read once the page is on screen; scans written meanwhile stay after it. */
  load(saved: FillState) {
    const mine = new Set(this.items.map((i) => i.key));
    this.commit([...saved.items.filter((i) => !mine.has(i.key)), ...this.items], this.levelCode ?? saved.levelCode);
  }

  closeLevel() {
    this.commit(this.items, null);
  }

  clearDone() {
    this.commit(this.items.filter(isOpen));
  }

  resume(): Promise<number> {
    this.stopped = null;
    this.deps.changed();
    return this.pump();
  }

  /** Sends what waits, oldest first, until nothing is left (or the session must be renewed). Returns the scans recorded. */
  async pump(): Promise<number> {
    if (this.running || this.stopped) return 0;
    this.running = true;
    let backoff = 0;
    let sent = 0;
    try {
      for (;;) {
        const next = this.items.find(isOpen);
        if (!next) break;
        this.patch(next.key, { status: "sending" });
        try {
          const done = await this.deps.send(next);
          this.patch(next.key, { ...done, status: "ok" });
          sent += 1;
          backoff = 0;
          if (this.offline) {
            this.offline = null;
            this.deps.changed();
          }
        } catch (err) {
          const verdict = this.deps.judge(err);
          if (verdict === "stop") {
            this.stopped = "Session expirée : reconnectez-vous, les scans en attente partiront ensuite.";
            this.patch(next.key, { status: "waiting" });
            break;
          }
          if (verdict === "retry") {
            // No answer: same scan, same key, a little later. The order is kept.
            backoff = Math.min(backoff ? backoff * 2 : 1_000, MAX_BACKOFF_MS);
            this.offline = `Connexion perdue : nouvel essai dans ${Math.round(backoff / 1000)} s. Continuez de scanner, rien n'est perdu.`;
            this.patch(next.key, { status: "waiting" });
            await this.deps.sleep(backoff);
            continue;
          }
          this.patch(next.key, { status: "error", text: err instanceof Error ? err.message : String(err) });
          const failed = this.items.find((i) => i.key === next.key);
          if (failed) this.deps.failed(failed);
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }
}
