import fs from "node:fs/promises";
import path from "node:path";
import { sendStockxEmail } from "@/lib/stockxAuthAlert";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { BUYER_DIR } from "@/lib/stockxBuyer/ledger";

/** Express customers: alert if still unbought after 3 h. Standard: 48 h. */
export const EXPRESS_SLA_MS = 3 * 60 * 60 * 1000;
export const STANDARD_SLA_MS = 48 * 60 * 60 * 1000;
export const SLA_DAILY_MS = 24 * 60 * 60 * 1000;

export const SLA_FILE = path.join(BUYER_DIR, "sla-alert.json");

export type SlaCause = "margin" | "oos" | "no_slug" | "no_size" | "not_stockx" | "open";

export type SlaLine = {
  key: string;
  orderRef: string;
  title: string;
  express: boolean;
  createdAt: number;
  cause: SlaCause;
  detail: string | null;
};

type SlaFile = { notified: string[]; open: SlaLine[]; lastDailyAt: number };

/** Map a buyer verdict to an SLA cause. Bought / held / done are not alerts. */
export function slaCause(status: string | null | undefined, reason: string | null | undefined): SlaCause | null {
  const st = String(status ?? "");
  const r = String(reason ?? "");
  if (st === "bought" || st === "done" || st === "held") return null;
  if (st === "too_expensive" || r === "margin" || r === "cap" || r === "margin_abort") return "margin";
  if (st === "no_sellers" || r === "oos_no_ask" || r === "oos") return "oos";
  if (r === "slug" || r === "slug_unresolved" || r === "no_slug") return "no_slug";
  if (r === "size_us_map" || r === "size_grid" || r === "no_size") return "no_size";
  if (st === "not_stockx" || r === "non_stockx" || r === "not_stockx") return "not_stockx";
  if (st === "needs_review" || st === "parked" || st === "retry" || st === "open") return "open";
  return null;
}

export function slaLimitMs(express: boolean): number {
  return express ? EXPRESS_SLA_MS : STANDARD_SLA_MS;
}

export function slaExceeded(express: boolean, createdAt: number, now: number): boolean {
  if (!Number.isFinite(createdAt) || createdAt < 0) return false;
  return now - createdAt >= slaLimitMs(express);
}

export function slaNotifyId(key: string, cause: SlaCause): string {
  return `${key}:${cause}`;
}

export function slaAction(cause: SlaCause): string {
  switch (cause) {
    case "margin":
      return "Lane standard vs prix payé. Sinon remboursement ou autre vendeur.";
    case "oos":
      return "Aucune offre StockX. Mettre le stock à 0 ou annuler / offre.";
    case "no_slug":
      return "Mapper le slug StockX.";
    case "no_size":
      return "Corriger la taille.";
    case "not_stockx":
      return "Pas sur StockX. Autre source ou annulation.";
    default:
      return "Encore ouverte après le délai. Acheter ou trancher.";
  }
}

/** The cause in words for a phone notification. */
export function slaCauseWords(cause: SlaCause): string {
  switch (cause) {
    case "margin":
      return "trop cher sur StockX";
    case "oos":
      return "aucun vendeur sur StockX";
    case "no_slug":
      return "produit introuvable sur StockX";
    case "no_size":
      return "taille introuvable sur StockX";
    case "not_stockx":
      return "pas sur StockX";
    default:
      return "le buyer n'arrive pas à l'acheter";
  }
}

/** Pure: phone notification for one line past its delay. */
export function slaPush(line: SlaLine, now: number): { title: string; message: string } {
  const ageH = Math.round((now - line.createdAt) / 3600_000);
  return {
    title: `Pas achetée ${line.orderRef}${line.express ? " (express)" : ""}`,
    message: `${line.title}\nDepuis ${ageH} h : ${slaCauseWords(line.cause)}.${line.detail ? `\n${line.detail.slice(0, 160)}` : ""}`,
  };
}

/** Review reason in words for a phone notification. */
export function reviewWords(reason: string): string {
  const r = String(reason ?? "");
  if (r === "prebuy_dedupe") return "un achat StockX non relié ou un mail de confirmation existe déjà pour cette paire : vérifier avant de racheter";
  if (r === "already_matched") return "déjà reliée à un achat StockX";
  if (r === "inflight_possible_buy") return "un achat StockX a peut-être été passé : vérifier l'historique StockX";
  if (r === "suspect_cheap") return "prix StockX suspect (bien plus bas que le retail)";
  if (r === "size_us_map" || r === "size_grid") return "taille introuvable sur la grille StockX";
  if (r === "slug" || r === "slug_unresolved") return "produit introuvable sur StockX";
  return r;
}

/** Pure: phone notification for a line that just went to review. */
export function reviewPush(l: { orderRef: string; title: string; express: boolean; reason: string; detail: string | null }): { title: string; message: string } {
  return {
    title: `En revue ${l.orderRef}${l.express ? " (express)" : ""}`,
    message: `${l.title}\n${reviewWords(l.reason)}.${l.detail ? `\n${l.detail.slice(0, 160)}` : ""}\nLe buyer ne la reprend pas seul.`,
  };
}

export function slaMail(lines: SlaLine[], kind: "line" | "daily"): { subject: string; text: string } {
  const rows = lines.map((l) => {
    const ageH = Math.round((Date.now() - l.createdAt) / 3600_000);
    const lane = l.express ? "express" : "standard";
    return `- ${l.orderRef} ${lane} ${ageH}h — ${l.title} — ${l.cause}${l.detail ? ` (${l.detail.slice(0, 100)})` : ""}. ${slaAction(l.cause)}`;
  });
  const subject =
    kind === "daily"
      ? `[Resell] Shopify: ${lines.length} commande(s) ouvertes hors délai`
      : `[Resell] Shopify hors délai: ${lines[0]?.orderRef ?? "ligne"} ${lines[0]?.cause ?? ""}`.trim();
  return {
    subject,
    text: [
      kind === "daily"
        ? "Commandes Shopify encore non achetées après le délai (express 3 h, standard 48 h)."
        : "Une commande Shopify a dépassé le délai sans achat.",
      "",
      ...rows,
      "",
      "Un mail par ligne et par cause. Pas un mail client.",
    ].join("\n"),
  };
}

/** Lines past SLA that have not already been mailed for this cause. */
export function slaFresh(lines: SlaLine[], notified: readonly string[], now: number): SlaLine[] {
  const seen = new Set(notified);
  return lines.filter((l) => slaExceeded(l.express, l.createdAt, now) && !seen.has(slaNotifyId(l.key, l.cause)));
}

async function readFileState(): Promise<SlaFile> {
  try {
    const j = JSON.parse(await fs.readFile(SLA_FILE, "utf8")) as SlaFile;
    return { notified: j.notified ?? [], open: j.open ?? [], lastDailyAt: Number(j.lastDailyAt) || 0 };
  } catch {
    return { notified: [], open: [], lastDailyAt: 0 };
  }
}

async function writeFileState(f: SlaFile): Promise<void> {
  await fs.mkdir(path.dirname(SLA_FILE), { recursive: true }).catch(() => undefined);
  await fs.writeFile(SLA_FILE, JSON.stringify(f), "utf8").catch(() => undefined);
}

/** Mail each new line+cause once. Never throws. */
export async function noteShopifySla(line: SlaLine, now = Date.now()): Promise<boolean> {
  try {
    if (!slaExceeded(line.express, line.createdAt, now)) return false;
    const f = await readFileState();
    const id = slaNotifyId(line.key, line.cause);
    f.open = [...f.open.filter((o) => o.key !== line.key), line];
    if (f.notified.includes(id)) {
      await writeFileState(f);
      return false;
    }
    const { subject, text } = slaMail([line], "line");
    const sent = await sendStockxEmail(subject, text).catch(() => false);
    await notifyNtfy({
      ...slaPush(line, now),
      priority: "high",
      tags: ["hourglass"],
      dedupeKey: `sla:${id}`,
    });
    if (sent) f.notified.push(id);
    await writeFileState(f);
    return sent;
  } catch {
    return false;
  }
}

/** One digest per day of every open line already past SLA. */
export async function maybeDailyShopifySla(lines: SlaLine[], now = Date.now()): Promise<boolean> {
  try {
    const due = lines.filter((l) => slaExceeded(l.express, l.createdAt, now));
    const f = await readFileState();
    if (now - f.lastDailyAt < SLA_DAILY_MS) return false;
    f.lastDailyAt = now;
    f.open = due;
    if (!due.length) {
      await writeFileState(f);
      return false;
    }
    const { subject, text } = slaMail(due, "daily");
    const sent = await sendStockxEmail(subject, text).catch(() => false);
    const day = new Date(now).toISOString().slice(0, 10);
    await notifyNtfy({
      title: `Pas achetées (${due.length})`,
      message: due
        .slice(0, 12)
        .map((l) => `${l.orderRef} ${l.title.slice(0, 30)} : ${slaCauseWords(l.cause)}`)
        .join("\n"),
      priority: "default",
      tags: ["calendar"],
      dedupeKey: `sla-daily:${day}`,
    });
    for (const l of due) {
      const id = slaNotifyId(l.key, l.cause);
      if (!f.notified.includes(id)) f.notified.push(id);
    }
    await writeFileState(f);
    return sent;
  } catch {
    return false;
  }
}
