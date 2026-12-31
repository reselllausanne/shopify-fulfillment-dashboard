/**
 * Finds sold pairs that are on the Aubonne shelf, opens a check for each one and tells the phone.
 * Runs from the buyer loop and from the Aubonne page, so the notification does not depend on the buyer being on.
 *
 * Until 2026-12-29 the check was written first and the message sent once, its failure ignored: order 218810280 (two
 * Nikes on the shelf at level HIGH) never reached Théo. Now a check stays « not told » until a message really left,
 * is tried again at every pass, and is recalled once a day while nobody answers. Shop orders ring too: before, the
 * buyer waited three days for them without telling anyone.
 */
import { prisma } from "@/app/lib/prisma";
import { zurichParts } from "@/lib/alerts/time";
import { notifyNtfy, type NtfyMessage } from "@/lib/notify/ntfy";
import { loadOpenOrders, type OpenOrder } from "@/lib/aubonne/opportunity";
import { aubonneWaitUntil, shelfSetFor } from "@/lib/aubonne/buyerWait";
import { CHECK_CAP_DAYS, pendingWaitUntil, readShelfChecks, writeShelfChecks, type ShelfCheck, type ShelfChecks } from "@/lib/aubonne/shelfStore";
import { gtinLeadingZeroVariants, stripGtinLeadingZeros } from "@/lib/aubonne/gtinLeadingZeros";

export type SyncResult = { opened: number; pending: number; told: number };
export type ShelfInfo = { name: string | null; sizeEu: string | null; level: string };

const HOUR = 3_600_000;
/** The store opens at 9; a reminder a day is enough. */
const TELL_FROM = 8;
const TELL_UNTIL = 20;
const REMIND_MS = 23 * HOUR;

export const checkKey = (o: Pick<OpenOrder, "channel" | "lineId" | "ref" | "gtin">) => o.lineId ?? `${o.channel}:${o.ref}:${stripGtinLeadingZeros(o.gtin)}`;

/** Pure: until when a check still matters (then the buyer takes the pair on StockX). */
export function checkOpenUntil(c: ShelfCheck, now: number): Date | null {
  if (c.status !== "pending") return null;
  return c.channel === "SHOPIFY" ? aubonneWaitUntil({ orderedAt: c.orderedAt, deadline: c.deadline }, now) : pendingWaitUntil(c, now);
}

/** Pure: the checks the phone must hear about now: never told, or told a day ago and still unanswered. */
export function checksToTell(checks: ShelfChecks, now: number): ShelfCheck[] {
  const h = zurichParts(new Date(now)).hour;
  if (h < TELL_FROM || h >= TELL_UNTIL) return [];
  const open = Object.values(checks).filter((c) => checkOpenUntil(c, now));
  const due = open.some((c) => {
    const last = c.remindedAt ?? c.notifiedAt;
    return !last || now - new Date(last).getTime() >= REMIND_MS;
  });
  return due ? open : [];
}

const LEVEL_WORDS: Record<string, string> = { HIGH: "beaucoup en rayon", MEDIUM: "quelques-unes en rayon", LOW: "peut-être la dernière" };
const day = (d: Date) => new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);

/** Pure: one message for everything that waits. */
export function shelfMessage(list: readonly ShelfCheck[], info: ReadonlyMap<string, ShelfInfo>, now: number, base = ""): NtfyMessage {
  const lines = list.map((c) => {
    const s = info.get(c.lineId);
    const size = c.size ?? s?.sizeEu ?? null;
    const name = c.title && !/^\d+$/.test(c.title) ? c.title : s?.name ?? c.title;
    return [`• ${name}${size && !name.includes(`(${size})`) ? ` ${size}` : ""}`, c.channel === "SHOPIFY" ? `boutique ${c.orderRef}` : `Galaxus ${c.orderRef}`, c.priceChf != null ? `vendue ${Math.round(c.priceChf)} CHF` : "", LEVEL_WORDS[s?.level ?? ""] ?? ""].filter(Boolean).join(" · ");
  });
  const until = list.map((c) => checkOpenUntil(c.notifiedAt || c.channel === "SHOPIFY" ? c : { ...c, notifiedAt: new Date(now).toISOString() }, now)).filter((d): d is Date => Boolean(d));
  const first = until.length ? new Date(Math.min(...until.map((d) => d.getTime()))) : null;
  return {
    title: list.length > 1 ? `${list.length} paires vendues sont à Aubonne` : "Une paire vendue est à Aubonne",
    message: `${lines.join("\n")}\nRéponds dans « À traiter » : Acheté à Aubonne, ou Pas dispo.${first ? ` Sans réponse, achat sur StockX dès le ${day(first)}.` : ""}`,
    priority: "high",
    tags: ["shopping_bags"],
    retriedByCaller: true,
    ...(base ? { click: `${base}/ops/a-traiter` } : {}),
  };
}

async function shelfInfo(open: readonly OpenOrder[]): Promise<Map<string, ShelfInfo>> {
  const rows = await prisma.aubonneStoreStock.findMany({ where: { gtin: { in: gtinLeadingZeroVariants(open.map((o) => o.gtin)) } }, select: { gtin: true, name: true, sizeEu: true, level: true } }).catch(() => []);
  const byGtin = new Map(rows.map((r) => [stripGtinLeadingZeros(r.gtin), r]));
  const out = new Map<string, ShelfInfo>();
  for (const o of open) {
    const r = byGtin.get(stripGtinLeadingZeros(o.gtin));
    if (r) out.set(checkKey(o), r);
  }
  return out;
}

export async function syncShelfChecks(log: (msg: string) => void = () => undefined, now = Date.now()): Promise<SyncResult> {
  const open = (await loadOpenOrders()).filter((o) => (o.channel === "GALAXUS" && o.lineId) || o.channel === "SHOPIFY");
  if (!open.length) return { opened: 0, pending: 0, told: 0 };
  const shelf = await shelfSetFor(open.map((o) => o.gtin));
  const checks = await readShelfChecks();
  const at = new Date(now).toISOString();
  // Only recent sales: an older pair is already past its wait and the buyer handles it as before.
  const since = now - CHECK_CAP_DAYS * 86_400_000;
  let opened = 0;
  for (const o of open) {
    const key = checkKey(o);
    if (checks[key] || new Date(o.at).getTime() < since || !shelf.has(stripGtinLeadingZeros(o.gtin))) continue;
    const c: ShelfCheck = { lineId: key, status: "pending", orderRef: o.ref, title: o.name ?? o.gtin, size: o.size, priceChf: o.priceChf, orderedAt: o.at, deadline: o.deadline, at, answeredAt: null, channel: o.channel === "SHOPIFY" ? "SHOPIFY" : "GALAXUS", notifiedAt: null };
    if (!checkOpenUntil(c, now)) continue;
    checks[key] = c;
    opened += 1;
    log(`aubonne check opened ${c.channel === "SHOPIFY" ? "shop" : "galaxus"} ${o.ref} ${c.title}`);
  }
  if (opened) await writeShelfChecks(checks);

  // A pair bought or cancelled meanwhile is no longer an open order: nothing to say about it.
  const still = new Set(open.map(checkKey));
  const tell = checksToTell(Object.fromEntries(Object.entries(checks).filter(([k]) => still.has(k))), now);
  let told = 0;
  if (tell.length) {
    const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
    if (await notifyNtfy(shelfMessage(tell, await shelfInfo(open), now, base))) {
      told = tell.length;
      // Read again: an answer may have come in while the message left.
      const latest = await readShelfChecks();
      for (const c of tell) if (latest[c.lineId]) latest[c.lineId] = { ...latest[c.lineId]!, notifiedAt: latest[c.lineId]!.notifiedAt ?? at, remindedAt: at };
      await writeShelfChecks(latest);
      log(`aubonne: ${told} pair(s) told to the phone`);
    } else {
      log(`aubonne: message NOT sent for ${tell.length} pair(s), tried again at the next pass`);
    }
  }
  return { opened, pending: Object.values(checks).filter((c) => checkOpenUntil(c, now)).length, told };
}
