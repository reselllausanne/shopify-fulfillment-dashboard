import type { AlertsConfig } from "./rules";
import { MIN, ddmm, hhmm, zurichParts } from "./time";
import type { Alert, LoopName, Snapshot, SystemStatus } from "./types";

/**
 * The morning page (07:30 Zurich, sent even when there is nothing to say): at most 12 lines, express first then
 * the oldest, "+N autres" for what does not fit, one line on the health of the system.
 *
 *   Resell 07:30 · 2 en retard · 4 à surveiller
 *   RETARD
 *   - #8123 Dunk Low 42 (express) : pas acheté depuis 9 h
 *   A SURVEILLER
 *   - …
 *   SYSTEME : carnet OK 07:28 · StockX OK · mails OK · buyer en halt depuis 02:10
 *
 * RETARD = urgent alerts (express or second level), A SURVEILLER = the others.
 */

export const DIGEST_MAX_LINES = 12;

const byExpressThenOldest = (a: Alert, b: Alert) => Number(b.express) - Number(a.express) || a.since.getTime() - b.since.getTime() || a.key.localeCompare(b.key);

/** "02:10" the same day in Zurich, "09.12 22:10" otherwise. */
function sinceLabel(d: Date, now: Date): string {
  return zurichParts(d).ymd === zurichParts(now).ymd ? hhmm(d) : `${ddmm(d)} ${hhmm(d)}`;
}

export function systemLine(s: SystemStatus, now: Date): string {
  const book = s.book ? (s.book.ok ? `carnet OK ${s.book.at ? hhmm(s.book.at) : ""}`.trim() : `carnet KO (dernier ${s.book.at ? sinceLabel(s.book.at, now) : "jamais"})`) : "carnet off";
  const stockx = s.stockx ? (s.stockx.ok ? "StockX OK" : "StockX muet") : "StockX off";
  const mail = s.mail ? (s.mail.ok ? "mails OK" : "mails muets") : "mails off";
  const buyer = s.haltSince ? `buyer en halt depuis ${sinceLabel(s.haltSince, now)}` : "buyer OK";
  return `SYSTEME : ${[book, stockx, mail, buyer, ...(s.partial ? ["lecture partielle"] : [])].join(" · ")}`;
}

export function renderDigest(alerts: Alert[], system: SystemStatus, now: Date): string {
  const sorted = [...alerts].sort(byExpressThenOldest);
  const late = sorted.filter((a) => a.severity === "urgent");
  const watch = sorted.filter((a) => a.severity !== "urgent");
  const lines = [`Resell ${hhmm(now)} · ${late.length} en retard · ${watch.length} à surveiller`];

  const sections = ([["RETARD", late], ["A SURVEILLER", watch]] as Array<[string, Alert[]]>).filter(([, list]) => list.length);
  if (!sections.length) {
    lines.push("Rien à signaler.");
  } else {
    const total = late.length + watch.length;
    let room = DIGEST_MAX_LINES - 2;
    if (total + sections.length > room) room -= 1;
    let shown = 0;
    for (const [title, list] of sections) {
      if (room < 2) break;
      lines.push(title);
      room -= 1;
      const take = list.slice(0, room);
      lines.push(...take.map((a) => `- ${a.text}`));
      room -= take.length;
      shown += take.length;
    }
    if (total > shown) lines.push(`+${total - shown} autres`);
  }
  lines.push(systemLine(system, now));
  return lines.join("\n");
}

/** Pure. How the loops look from the heartbeats: what the SYSTEME line says. */
export function buildSystemStatus(snapshot: Pick<Snapshot, "heartbeats" | "halt"> & Partial<Pick<Snapshot, "partial">>, now: Date, cfg: AlertsConfig): SystemStatus {
  const t = now.getTime();
  const { loops, startedAt } = snapshot.heartbeats;
  const status = (name: LoopName, maxAgeMs: number) => {
    const beat = loops[name];
    if (!beat.enabled) return null;
    return { ok: t - (beat.lastAt ?? startedAt).getTime() <= maxAgeMs, at: beat.lastAt };
  };
  return {
    book: status("orderbook", cfg.bookStaleMin * MIN),
    stockx: status("stockxSync", cfg.loopFactor * cfg.loopIntervalMin.stockxSync * MIN),
    mail: status("mail", cfg.loopFactor * cfg.loopIntervalMin.mail * MIN),
    haltSince: snapshot.halt?.since ?? null,
    partial: Boolean(snapshot.partial),
  };
}
