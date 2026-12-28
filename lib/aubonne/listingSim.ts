/**
 * Dry run of « list the Aubonne shelf on Galaxus »: nothing is sent anywhere. Every few hours the
 * scanned styles are read again at Nike, and we note which sizes would go on sale and which would
 * have to come off, and why. After a few days the log says how often the shelf empties under us.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const SIM = { minProfitChf: 10, priceMaxAgeDays: 14, days: 7, everyMs: 3 * 60 * 60 * 1000 };

export type SimSize = {
  gtin: string;
  sizeEu: string | null;
  level: string | null;
  sellExVatChf: number | null;
  netRevenueChf: number | null;
};
export type SimStyle = {
  styleColor: string;
  tagPriceChf: number;
  priceSeenAt: string;
  /** False: Nike did not answer this round. */
  checked: boolean;
  sizes: SimSize[];
};
export type Listed = { styleColor: string; sizeEu: string; sellExVatChf: number; profitChf: number; since: string };
export type SimState = { startedAt: string; lastRunAt: string; rounds: number; listed: Record<string, Listed> };
export type SimEvent = { at: string; type: "in" | "out"; gtin: string; reason: string } & Omit<Listed, "since">;

/** Why this size may not be on sale right now; null when it may. */
function refusal(style: SimStyle, s: SimSize | undefined, now: Date): string | null {
  if (!style.checked) return "Nike n'a pas répondu";
  if (now.getTime() - Date.parse(style.priceSeenAt) > SIM.priceMaxAgeDays * 86_400_000) return "prix magasin trop vieux";
  if (!s || !s.level || s.level === "OOS") return "épuisé";
  if (s.level !== "HIGH" && s.level !== "MEDIUM") return "stock bas";
  if (!s.sizeEu) return "pointure inconnue";
  if (s.sellExVatChf == null || s.netRevenueChf == null) return "pas de prix de vente";
  if (s.netRevenueChf - style.tagPriceChf < SIM.minProfitChf) return "marge trop faible";
  return null;
}

export function simRound(prev: SimState | null, styles: SimStyle[], now: Date): { state: SimState; events: SimEvent[] } {
  const at = now.toISOString();
  const listed: Record<string, Listed> = {};
  const events: SimEvent[] = [];
  for (const style of styles) {
    for (const s of style.sizes) {
      if (refusal(style, s, now)) continue;
      const before = prev?.listed[s.gtin];
      const row: Listed = {
        styleColor: style.styleColor,
        sizeEu: s.sizeEu!,
        sellExVatChf: s.sellExVatChf!,
        profitChf: Math.round((s.netRevenueChf! - style.tagPriceChf) * 100) / 100,
        since: before?.since ?? at,
      };
      listed[s.gtin] = row;
      if (!before) {
        const { since: _since, ...rest } = row;
        events.push({ at, type: "in", gtin: s.gtin, reason: "mise en vente", ...rest });
      }
    }
  }
  for (const [gtin, row] of Object.entries(prev?.listed ?? {})) {
    if (listed[gtin]) continue;
    const style = styles.find((x) => x.styleColor === row.styleColor);
    const reason = style ? refusal(style, style.sizes.find((s) => s.gtin === gtin), now) ?? "retiré" : "plus dans la liste";
    const { since: _since, ...rest } = row;
    events.push({ at, type: "out", gtin, reason, ...rest });
  }
  return { state: { startedAt: prev?.startedAt ?? at, lastRunAt: at, rounds: (prev?.rounds ?? 0) + 1, listed }, events };
}

const DIR = () => process.env.AUBONNE_SIM_DIR || path.join(process.cwd(), ".data", "aubonne-sim");

export async function readSimState(): Promise<SimState | null> {
  const text = await readFile(path.join(DIR(), "state.json"), "utf8").catch(() => "");
  return text ? (JSON.parse(text) as SimState) : null;
}

export async function readSimEvents(): Promise<SimEvent[]> {
  const text = await readFile(path.join(DIR(), "events.jsonl"), "utf8").catch(() => "");
  return text.split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as SimEvent] : [];
    } catch {
      return [];
    }
  });
}

export async function writeSim(state: SimState, events: SimEvent[]): Promise<void> {
  await mkdir(DIR(), { recursive: true });
  if (events.length) await appendFile(path.join(DIR(), "events.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  await writeFile(path.join(DIR(), "state.tmp"), JSON.stringify(state));
  await rename(path.join(DIR(), "state.tmp"), path.join(DIR(), "state.json"));
}

export function simReport(state: SimState | null, events: SimEvent[]): string {
  if (!state) return "La simulation n'a pas encore tourné.";
  const listed = Object.values(state.listed);
  const outs = events.filter((e) => e.type === "out");
  const why = new Map<string, number>();
  for (const e of outs) why.set(e.reason, (why.get(e.reason) ?? 0) + 1);
  const when = (iso: string) => new Date(iso).toLocaleString("fr-CH", { timeZone: "Europe/Zurich" });
  return [
    "SIMULATION (rien n'est envoyé à Galaxus)",
    `Début ${when(state.startedAt)} · dernière relecture ${when(state.lastRunAt)} · ${state.rounds} relectures`,
    `En vente maintenant : ${listed.length} tailles, ${new Set(listed.map((l) => l.styleColor)).size} modèles`,
    `Mises en vente : ${events.length - outs.length} · retraits : ${outs.length}`,
    ...[...why].sort((a, b) => b[1] - a[1]).map(([r, n]) => `  ${r} : ${n}`),
    "",
    "En vente (modèle, pointure, prix HT, gain par paire) :",
    ...listed
      .sort((a, b) => a.styleColor.localeCompare(b.styleColor) || a.sizeEu.localeCompare(b.sizeEu))
      .map((l) => `${l.styleColor}  EU ${l.sizeEu}  ${l.sellExVatChf.toFixed(2)}  +${l.profitChf.toFixed(2)}`),
    "",
    "Derniers retraits :",
    ...outs.slice(-50).reverse().map((e) => `${when(e.at)}  ${e.styleColor}  EU ${e.sizeEu}  ${e.reason}`),
  ].join("\n");
}
