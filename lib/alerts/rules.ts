import { alertKey, type Alert, type AlertKind, type AlertLevel, type AlertUnit, type Snapshot } from "./types";
import { DAY, HOUR, MIN, ddmm, fmtAge } from "./time";

/**
 * Pure rules of the alerts: a Snapshot and a clock in, a list of alerts out. No database, no file, no network.
 *
 * Every threshold is a delay after which the condition is "late" (strictly greater: exactly at the threshold
 * nothing rings). Level 1 is the first warning, level 2 comes once the delay has doubled (ALERTS_LEVEL2_FACTOR).
 * Level 2 and every express order are "urgent" (loud push); the rest is "warn". Units whose sku starts with NER_
 * (by sku, not by channel: NER ships its own lines) and every Decathlon unit are never alerted.
 *
 * Kinds (default level-1 delay) and the environment variable that moves it:
 *
 *   ORDER_NOT_IN_BOOK    paid Shopify / live Galaxus order with no unit in the book    2 h     ALERTS_MISSING_H
 *                        (orders older than ALERTS_MISSING_MAX_AGE_H = 72 h are no longer chased)
 *   TO_BUY               ordered, nothing bought, no purchase cancelled                express 3 h / 24 h
 *                                                                                      ALERTS_TO_BUY_EXPRESS_H / ALERTS_TO_BUY_H
 *   REBUY_PENDING        a purchase fell through, the pair is to be bought again       express 4 h / 24 h
 *                        (the key holds the cancellation date: a new cancellation rings again)
 *                                                                                      ALERTS_REBUY_EXPRESS_H / ALERTS_REBUY_H
 *   NO_TRACKING          bought, still no parcel number                                48 h    ALERTS_NO_TRACKING_H
 *   STX_LATE             bought / in transit, promised delivery (eta) passed           24 h    ALERTS_STX_LATE_H
 *   ARRIVED_NOT_SHIPPED  pair here (ARRIVED, IN_STOCK, PICKED, PACKED), not shipped    express 4 h / 24 h
 *                                                                                      ALERTS_ARRIVED_EXPRESS_H / ALERTS_ARRIVED_H
 *   NOT_CONFIRMED        LABELLED / HANDED_OVER without confirmation to the channel    2 h     ALERTS_NOT_CONFIRMED_H
 *                        and Galaxus shipments with a parcel number whose DELR is PENDING / ERROR
 *                                                                                      60 min  ALERTS_DELR_MIN
 *   GALAXUS_PROMISE      open Galaxus unit: level 1 from (arrivalDateEnd - 2 d), level 2 once arrivalDateEnd
 *                        has passed. Express: level 1 not before orderDate + 24 h      ALERTS_PROMISE_LEAD_D / ALERTS_PROMISE_EXPRESS_H
 *   BUYER_HALTED         buyer.halt present for more than 2 h and at least one TO_BUY  ALERTS_BUYER_HALT_H
 *                        unit waiting (whatever its age)
 *   BOOK_SYNC_STALE      no order book pass 15 min after start / last pass, or a      ALERTS_BOOK_STALE_MIN / ALERTS_BOOK_FAIL_PASSES
 *                        channel failing for 3 passes in a row (level 2 at twice that)
 *   LOOP_SILENT          a switched-on loop silent for 2 x its interval (StockX sync    ALERTS_LOOP_FACTOR (x the loop's own *_INTERVAL_MS)
 *                        60 min, mails 30 min, inbound parcels 30 min)
 *   FEED_FAILED          last finished Galaxus feed run failed, or no success in 6 h   ALERTS_FEED_STALE_H
 *   JOB_STALE            delr-retry / shopify-order-sync last finished > 3 h ago       ALERTS_JOB_STALE_H
 *
 * Also: ALERTS_LEVEL2_FACTOR (2). Quiet hours, digest time, push cap and loop interval are read by the sender and
 * the loop (ALERTS_QUIET_START / ALERTS_QUIET_END / ALERTS_DIGEST_AT / ALERTS_MAX_PUSH / ALERTS_INTERVAL_MS).
 */

export type AlertsConfig = {
  level2Factor: number;
  missingH: number;
  missingMaxAgeH: number;
  toBuyExpressH: number;
  toBuyH: number;
  rebuyExpressH: number;
  rebuyH: number;
  noTrackingH: number;
  stxLateH: number;
  arrivedExpressH: number;
  arrivedH: number;
  notConfirmedH: number;
  delrMin: number;
  promiseLeadD: number;
  promiseExpressH: number;
  buyerHaltH: number;
  bookStaleMin: number;
  bookFailPasses: number;
  loopFactor: number;
  /** Minutes between two passes of each loop (the loops' own settings). */
  loopIntervalMin: { stockxSync: number; mail: number; inbound: number };
  feedStaleH: number;
  jobStaleH: number;
  jobNames: string[];
  /** Quiet hours in Europe/Zurich: [start, end), only urgent pushes go out. */
  quietStartH: number;
  quietEndH: number;
  digestHour: number;
  digestMinute: number;
  maxPushPerTick: number;
};

export const DEFAULT_CONFIG: AlertsConfig = {
  level2Factor: 2,
  missingH: 2,
  missingMaxAgeH: 72,
  toBuyExpressH: 3,
  toBuyH: 24,
  rebuyExpressH: 4,
  rebuyH: 24,
  noTrackingH: 48,
  stxLateH: 24,
  arrivedExpressH: 4,
  arrivedH: 24,
  notConfirmedH: 2,
  delrMin: 60,
  promiseLeadD: 2,
  promiseExpressH: 24,
  buyerHaltH: 2,
  bookStaleMin: 15,
  bookFailPasses: 3,
  loopFactor: 2,
  loopIntervalMin: { stockxSync: 60, mail: 30, inbound: 30 },
  feedStaleH: 6,
  jobStaleH: 3,
  jobNames: ["ops-delr-retry", "ops-shopify-order-sync"],
  quietStartH: 22,
  quietEndH: 7,
  digestHour: 7,
  digestMinute: 30,
  maxPushPerTick: 6,
};

const num = (v: string | undefined, fallback: number, min = 0) => {
  const n = Number(String(v ?? "").trim().replace(",", "."));
  return String(v ?? "").trim() !== "" && Number.isFinite(n) && n > min ? n : fallback;
};

/** "07:30" → [7, 30]; anything else keeps the default. */
function clock(v: string | undefined, fallback: [number, number]): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? "").trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h < 24 && mi < 60 ? [h, mi] : fallback;
}

const hourOf = (v: string | undefined, fallback: number) => {
  const n = Number(String(v ?? "").trim());
  return String(v ?? "").trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
};

/** The configuration from `ALERTS_*` (and the loops' own interval settings); a bad value keeps the default. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AlertsConfig {
  const d = DEFAULT_CONFIG;
  const intervalMin = (v: string | undefined, fallbackMin: number, minMin: number) => Math.max(num(v, fallbackMin * MIN) / MIN, minMin);
  const [digestHour, digestMinute] = clock(env.ALERTS_DIGEST_AT, [d.digestHour, d.digestMinute]);
  return {
    level2Factor: num(env.ALERTS_LEVEL2_FACTOR, d.level2Factor, 1),
    missingH: num(env.ALERTS_MISSING_H, d.missingH),
    missingMaxAgeH: num(env.ALERTS_MISSING_MAX_AGE_H, d.missingMaxAgeH),
    toBuyExpressH: num(env.ALERTS_TO_BUY_EXPRESS_H, d.toBuyExpressH),
    toBuyH: num(env.ALERTS_TO_BUY_H, d.toBuyH),
    rebuyExpressH: num(env.ALERTS_REBUY_EXPRESS_H, d.rebuyExpressH),
    rebuyH: num(env.ALERTS_REBUY_H, d.rebuyH),
    noTrackingH: num(env.ALERTS_NO_TRACKING_H, d.noTrackingH),
    stxLateH: num(env.ALERTS_STX_LATE_H, d.stxLateH),
    arrivedExpressH: num(env.ALERTS_ARRIVED_EXPRESS_H, d.arrivedExpressH),
    arrivedH: num(env.ALERTS_ARRIVED_H, d.arrivedH),
    notConfirmedH: num(env.ALERTS_NOT_CONFIRMED_H, d.notConfirmedH),
    delrMin: num(env.ALERTS_DELR_MIN, d.delrMin),
    promiseLeadD: num(env.ALERTS_PROMISE_LEAD_D, d.promiseLeadD),
    promiseExpressH: num(env.ALERTS_PROMISE_EXPRESS_H, d.promiseExpressH),
    buyerHaltH: num(env.ALERTS_BUYER_HALT_H, d.buyerHaltH),
    bookStaleMin: num(env.ALERTS_BOOK_STALE_MIN, d.bookStaleMin),
    bookFailPasses: Math.round(num(env.ALERTS_BOOK_FAIL_PASSES, d.bookFailPasses, 0)),
    loopFactor: num(env.ALERTS_LOOP_FACTOR, d.loopFactor),
    loopIntervalMin: {
      stockxSync: intervalMin(env.ORDERBOOK_STOCKX_SYNC_INTERVAL_MS, d.loopIntervalMin.stockxSync, 15),
      mail: intervalMin(env.ORDERBOOK_MAIL_TRACKING_INTERVAL_MS, d.loopIntervalMin.mail, 5),
      inbound: intervalMin(env.STOCKX_INBOUND_SYNC_INTERVAL_MS, d.loopIntervalMin.inbound, 5),
    },
    feedStaleH: num(env.ALERTS_FEED_STALE_H, d.feedStaleH),
    jobStaleH: num(env.ALERTS_JOB_STALE_H, d.jobStaleH),
    jobNames: d.jobNames,
    quietStartH: hourOf(env.ALERTS_QUIET_START, d.quietStartH),
    quietEndH: hourOf(env.ALERTS_QUIET_END, d.quietEndH),
    digestHour,
    digestMinute,
    maxPushPerTick: Math.round(num(env.ALERTS_MAX_PUSH, d.maxPushPerTick, 0)),
  };
}

// ───────────────────────────── helpers ─────────────────────────────

const NER = /^NER_/i;

/** NER ships its own Galaxus lines and Decathlon stays out: never ours to chase. */
export function isExcluded(u: Pick<AlertUnit, "channel" | "sku">): boolean {
  return u.channel === "DECATHLON" || NER.test(String(u.sku ?? "").trim());
}

const MAX_TEXT = 100;
const clip = (s: string, n = MAX_TEXT) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…`);

/** "#8123" for Shopify, "G215509412" for Galaxus: where the order lives in two characters. */
export function refTag(channel: string, orderRef: string): string {
  const r = String(orderRef ?? "").trim().replace(/^#/, "");
  return channel === "SHOPIFY" ? `#${r}` : channel.startsWith("GALAXUS") ? `G${r}` : `#${r}`;
}

/** "#8123 Dunk Low 42 (express) : pas acheté depuis 9 h", the product name shortened to keep it under 100 characters. */
export function unitText(u: Pick<AlertUnit, "channel" | "orderRef" | "productName" | "sizeLabel" | "express">, phrase: string): string {
  const size = String(u.sizeLabel ?? "").trim();
  const head = refTag(u.channel, u.orderRef);
  const tail = `${size ? ` ${size}` : ""}${u.express ? " (express)" : ""} : ${phrase}`;
  const room = Math.max(8, MAX_TEXT - head.length - 1 - tail.length);
  const name = String(u.productName ?? "").trim();
  return clip(`${head} ${name.length > room ? `${name.slice(0, room - 1).trimEnd()}…` : name}${tail}`);
}

function levelOf(ageMs: number, t1Ms: number, factor: number): AlertLevel | null {
  if (ageMs > t1Ms * factor) return 2;
  if (ageMs > t1Ms) return 1;
  return null;
}

function make(kind: AlertKind, subjectId: string, level: AlertLevel, o: { express?: boolean; orderRef?: string; text: string; since: Date }): Alert {
  const express = Boolean(o.express);
  return { key: alertKey(kind, subjectId, level), kind, level, severity: express || level === 2 ? "urgent" : "warn", express, orderRef: o.orderRef ?? "", text: clip(o.text), since: o.since };
}

const OPEN_FOR_BUYER = new Set(["ORDERED"]);
const HERE = new Set(["ARRIVED", "IN_STOCK", "PICKED", "PACKED"]);
const LEFT_UNCONFIRMED = new Set(["LABELLED", "HANDED_OVER"]);
const OPEN_STATES = new Set(["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED"]);

// ───────────────────────────── the rules ─────────────────────────────

export function computeAlerts(snapshot: Snapshot, now: Date, cfg: AlertsConfig = DEFAULT_CONFIG): Alert[] {
  const out = new Map<string, Alert>();
  const add = (a: Alert | null) => {
    if (a && !out.has(a.key)) out.set(a.key, a);
  };
  const t = now.getTime();
  const f = cfg.level2Factor;
  let toBuyWaiting = 0;

  for (const u of snapshot.units) {
    if (isExcluded(u)) continue;
    const express = u.express;
    const ref = u.orderRef;
    const subject = u.id;

    if (OPEN_FOR_BUYER.has(u.state)) {
      if (u.supplyCancelledAt) {
        const since = u.supplyCancelledAt;
        const level = levelOf(t - since.getTime(), (express ? cfg.rebuyExpressH : cfg.rebuyH) * HOUR, f);
        if (level) add(make("REBUY_PENDING", `${subject}@${since.getTime()}`, level, { express, orderRef: ref, since, text: unitText(u, `achat annulé, rachat en attente depuis ${fmtAge(t - since.getTime())}`) }));
      } else if (!u.supplierRef && !u.supplierName) {
        toBuyWaiting += 1;
        const since = u.orderedAt;
        const level = levelOf(t - since.getTime(), (express ? cfg.toBuyExpressH : cfg.toBuyH) * HOUR, f);
        if (level) add(make("TO_BUY", subject, level, { express, orderRef: ref, since, text: unitText(u, `pas acheté depuis ${fmtAge(t - since.getTime())}`) }));
      }
    }

    if (u.state === "BOUGHT" && !u.tracking) {
      const since = u.purchasedAt ?? u.stateAt;
      const level = levelOf(t - since.getTime(), cfg.noTrackingH * HOUR, f);
      if (level) add(make("NO_TRACKING", subject, level, { express, orderRef: ref, since, text: unitText(u, `acheté sans numéro de colis depuis ${fmtAge(t - since.getTime())}`) }));
    }

    if ((u.state === "BOUGHT" || u.state === "IN_TRANSIT") && u.eta) {
      const level = levelOf(t - u.eta.getTime(), cfg.stxLateH * HOUR, f);
      if (level) add(make("STX_LATE", subject, level, { express, orderRef: ref, since: u.eta, text: unitText(u, `colis fournisseur en retard de ${fmtAge(t - u.eta.getTime())}`) }));
    }

    if (HERE.has(u.state)) {
      const level = levelOf(t - u.stateAt.getTime(), (express ? cfg.arrivedExpressH : cfg.arrivedH) * HOUR, f);
      if (level) add(make("ARRIVED_NOT_SHIPPED", subject, level, { express, orderRef: ref, since: u.stateAt, text: unitText(u, `paire là, pas expédiée depuis ${fmtAge(t - u.stateAt.getTime())}`) }));
    }

    if (LEFT_UNCONFIRMED.has(u.state)) {
      const level = levelOf(t - u.stateAt.getTime(), cfg.notConfirmedH * HOUR, f);
      if (level) add(make("NOT_CONFIRMED", subject, level, { express, orderRef: ref, since: u.stateAt, text: unitText(u, `${u.state === "LABELLED" ? "étiquette faite, expédition non confirmée" : "remis au transporteur, canal pas prévenu"} depuis ${fmtAge(t - u.stateAt.getTime())}`) }));
    }

    if (u.channel.startsWith("GALAXUS") && OPEN_STATES.has(u.state)) add(promiseAlert(u, snapshot, t, cfg));
  }

  for (const s of snapshot.shipmentsDelr) {
    const level = levelOf(t - s.since.getTime(), cfg.delrMin * MIN, f);
    if (!level) continue;
    const what = s.status === "ERROR" ? "en erreur" : "pas partie";
    add(make("NOT_CONFIRMED", `delr-${s.id}`, level, { orderRef: s.orderRef, since: s.since, text: clip(`G${s.orderRef.replace(/^#/, "")} : confirmation Galaxus (DELR) ${what} depuis ${fmtAge(t - s.since.getTime())}`) }));
  }

  const book = snapshot.heartbeats.loops.orderbook;
  if (book.enabled) {
    for (const m of snapshot.missingOrders) {
      const age = t - m.createdAt.getTime();
      if (age > cfg.missingMaxAgeH * HOUR) continue;
      const level = levelOf(age, cfg.missingH * HOUR, f);
      if (!level) continue;
      const tag = refTag(m.channel === "SHOPIFY" ? "SHOPIFY" : "GALAXUS_DIRECT", m.orderRef);
      add(make("ORDER_NOT_IN_BOOK", m.subjectId, level, { express: m.express, orderRef: m.orderRef, since: m.createdAt, text: clip(`${tag}${m.express ? " (express)" : ""} : commande ${m.channel === "SHOPIFY" ? "payée " : ""}absente du carnet depuis ${fmtAge(age)}`) }));
    }
  }

  if (snapshot.halt && toBuyWaiting > 0) {
    const since = snapshot.halt.since;
    const level = levelOf(t - since.getTime(), cfg.buyerHaltH * HOUR, f);
    if (level) add(make("BUYER_HALTED", "buyer", level, { since, text: `acheteur en halt depuis ${fmtAge(t - since.getTime())}, ${toBuyWaiting} paire${toBuyWaiting > 1 ? "s" : ""} à acheter` }));
  }

  bookAlerts(snapshot, t, cfg, add);
  loopAlerts(snapshot, t, cfg, add);
  add(feedAlert(snapshot, t, cfg));
  for (const a of jobAlerts(snapshot, t, cfg)) add(a);

  return [...out.values()].sort((a, b) => Number(b.express) - Number(a.express) || b.level - a.level || a.since.getTime() - b.since.getTime() || a.key.localeCompare(b.key));
}

/**
 * Galaxus promised an arrival window; arrivalDateEnd is read as the latest day the customer should have the parcel.
 * Level 1 from two days before it, level 2 once it has passed. Express orders are never flagged before their
 * first 24 h (their promise is short; two days before it would ring at once).
 */
function promiseAlert(u: AlertUnit, snapshot: Snapshot, t: number, cfg: AlertsConfig): Alert | null {
  const end = snapshot.galaxusLines[u.lineRef]?.arrivalDateEnd ?? null;
  let first: number | null = end ? end.getTime() - cfg.promiseLeadD * DAY : null;
  if (u.express) {
    const floor = u.orderedAt.getTime() + cfg.promiseExpressH * HOUR;
    first = first === null ? floor : Math.max(first, floor);
  }
  if (first === null) return null;
  const late = end !== null && t > end.getTime();
  if (!late && !(t > first)) return null;
  const level: AlertLevel = late ? 2 : 1;
  const since = late ? end! : new Date(first);
  const day = end ? ddmm(end) : null;
  const phrase = late ? `promesse Galaxus du ${day} dépassée, pas expédiée` : day ? `livraison promise le ${day}, encore à préparer` : `express depuis ${fmtAge(t - u.orderedAt.getTime())}, encore à préparer`;
  return make("GALAXUS_PROMISE", u.id, level, { express: u.express, orderRef: u.orderRef, since, text: unitText(u, phrase) });
}

function bookAlerts(snapshot: Snapshot, t: number, cfg: AlertsConfig, add: (a: Alert | null) => void): void {
  const book = snapshot.heartbeats.loops.orderbook;
  if (!book.enabled) return;
  const ref = book.lastAt ?? snapshot.heartbeats.startedAt;
  const age = t - ref.getTime();
  const level = levelOf(age, cfg.bookStaleMin * MIN, cfg.level2Factor);
  if (level) {
    add(make("BOOK_SYNC_STALE", "silent", level, { since: ref, text: book.lastAt ? `carnet pas relu depuis ${fmtAge(age)}` : `carnet jamais relu depuis le démarrage du worker (${fmtAge(age)})` }));
  }
  for (const [channel, passes] of Object.entries(book.failStreaks)) {
    if (passes < cfg.bookFailPasses) continue;
    const lv: AlertLevel = passes >= cfg.bookFailPasses * cfg.level2Factor ? 2 : 1;
    add(make("BOOK_SYNC_STALE", `channel-${channel}`, lv, { since: ref, text: `carnet : ${channel} illisible depuis ${passes} passages` }));
  }
}

const LOOP_LABEL = { stockxSync: "synchro des achats StockX", mail: "lecture des mails fournisseurs", inbound: "synchro des colis StockX entrants" } as const;

function loopAlerts(snapshot: Snapshot, t: number, cfg: AlertsConfig, add: (a: Alert | null) => void): void {
  for (const name of ["stockxSync", "mail", "inbound"] as const) {
    const beat = snapshot.heartbeats.loops[name];
    if (!beat.enabled) continue;
    const ref = beat.lastAt ?? snapshot.heartbeats.startedAt;
    const age = t - ref.getTime();
    const level = levelOf(age, cfg.loopFactor * cfg.loopIntervalMin[name] * MIN, cfg.level2Factor);
    if (level) add(make("LOOP_SILENT", name, level, { since: ref, text: `${LOOP_LABEL[name]} muette depuis ${fmtAge(age)}` }));
  }
}

function feedAlert(snapshot: Snapshot, t: number, cfg: AlertsConfig): Alert | null {
  const finished = snapshot.feedRuns.filter((r) => r.finishedAt).sort((a, b) => b.finishedAt!.getTime() - a.finishedAt!.getTime());
  if (!snapshot.feedRuns.length) return null;
  const lastOk = finished.find((r) => r.success) ?? null;
  const failedLast = finished.length > 0 && !finished[0].success;
  const oldest = snapshot.feedRuns.reduce((m, r) => Math.min(m, r.startedAt.getTime()), t);
  const since = lastOk ? lastOk.finishedAt! : new Date(oldest);
  const age = t - since.getTime();
  const stale = age > cfg.feedStaleH * HOUR;
  if (!failedLast && !stale) return null;
  const level: AlertLevel = age > cfg.feedStaleH * HOUR * cfg.level2Factor ? 2 : 1;
  const text = failedLast ? `export Galaxus en échec${lastOk ? `, dernier réussi il y a ${fmtAge(age)}` : ""}` : `aucun export Galaxus réussi depuis ${fmtAge(age)}`;
  return make("FEED_FAILED", "feed", level, { since, text });
}

function jobAlerts(snapshot: Snapshot, t: number, cfg: AlertsConfig): Alert[] {
  const out: Alert[] = [];
  for (const name of cfg.jobNames) {
    const runs = snapshot.jobRuns.filter((r) => r.jobName === name);
    if (!runs.length) continue;
    const last = runs.reduce((m, r) => Math.max(m, r.finishedAt.getTime()), 0);
    const level = levelOf(t - last, cfg.jobStaleH * HOUR, cfg.level2Factor);
    if (level) out.push(make("JOB_STALE", name, level, { since: new Date(last), text: `tâche ${name.replace(/^ops-/, "")} sans passage depuis ${fmtAge(t - last)}` }));
  }
  return out;
}
