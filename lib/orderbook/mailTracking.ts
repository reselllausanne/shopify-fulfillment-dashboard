import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { prisma } from "@/app/lib/prisma";
import { touch } from "@/lib/alerts/heartbeat";
import { bookTablesExist, cancelUnitSupply, setUnitSupply, type BookDb, type BookUnit } from "./book";

/**
 * The order mailbox (the address used at checkout everywhere) receives the suppliers' mails about each purchase.
 * For a purchase known by its order number, this reads the mails that name it and learns two things:
 *   - the carrier's parcel number next to it (the pair becomes "in transit" with an estimated delivery);
 *   - the supplier's own word on the parcel: "delivered" moves the pair to ARRIVED, whatever the channel's
 *     last reading says (the Galaxus/Shopify copies of a StockX purchase are only refreshed when someone opens
 *     the order, so a pair delivered weeks ago can still read "in transit, late").
 *
 *   STOCKX_OTP_IMAP_USER / STOCKX_OTP_IMAP_PASSWORD   the mailbox (same as the StockX code reader)
 *   ORDERBOOK_MAIL_TRACKING=1                         also look by itself, every ORDERBOOK_MAIL_TRACKING_INTERVAL_MS
 *                                                     (default 30 min); off by default: a screen asks for one pair
 */

export type TrackingGuess = { tracking: string; carrier: string; days: number };
export type MailHit = TrackingGuess & { subject: string | null; from: string | null; at: Date | null; /** Other numbers the same mail names, for a person to judge. */ others: TrackingGuess[] };
export type MailStatusKind = "DELIVERED" | "SHIPPED" | "CANCELLED";
export type MailStatus = { kind: MailStatusKind; subject: string | null; from: string | null; at: Date | null };
export type MailSearch = { hit: MailHit | null; status: MailStatus | null; /** The delivery date the supplier promised, when a mail says one. */ eta: Date | null; searched: number; error: string | null };

/** Carrier formats; those too plain to stand alone need the carrier named in the mail. `days`: usual delivery time. */
const CARRIERS: Array<{ carrier: string; re: RegExp; needs?: RegExp; days: number }> = [
  { carrier: "UPS", re: /\b1Z[0-9A-Z]{16}\b/g, days: 3 },
  { carrier: "Poste suisse", re: /\b99\.?\d{2}\.?\d{6}\.?\d{8}\b/g, days: 2 },
  { carrier: "DHL", re: /\b(?:JJD|JVGL|JD)\d{12,22}\b/g, days: 4 },
  { carrier: "Hermes", re: /\bH\d{19}\b/g, days: 5 },
  { carrier: "DHL Express", re: /\b\d{10}\b/g, needs: /\bdhl\b/i, days: 3 },
  { carrier: "FedEx", re: /\b\d{12}(?:\d{3})?\b/g, needs: /\bfedex\b/i, days: 3 },
  { carrier: "DPD", re: /\b\d{14}\b/g, needs: /\bdpd\b/i, days: 4 },
  { carrier: "GLS", re: /\b\d{11,12}\b/g, needs: /\bgls\b/i, days: 4 },
  { carrier: "Poste suisse", re: /\b\d{18}\b/g, needs: /\b(?:post|poste|swiss ?post)\b/i, days: 2 },
];
const GENERIC = /(?:tracking|suivi|sendungs(?:nummer|verfolgung)|trackingnummer|num[ée]ro de colis|colis n[°o]|parcel number|shipment number)\s*(?:number|nummer|n[°o]\.?|:|#)?\s*:?\s*([0-9A-Z][0-9A-Z.-]{7,34})/gi;
/** The surest source: the carrier's own tracking link in the mail, with the number as a parameter. */
const TRACK_URL = /https?:\/\/([^\s"'<>/]+)[^\s"'<>]*?[?&](?:tracking-id|trackingid|tracknum|tracknumbers|trackingnumber|tracking_number|tracking_numbers|trackingnumbers|idc|sendungsnummer|shipmentnumber|parcelnumber|piececode|formattedParcelCodes|match)=([0-9A-Z.%-]{8,40})/gi;
const HOSTS: Array<{ re: RegExp; carrier: string; days: number }> = [
  { re: /dhl/i, carrier: "DHL", days: 3 },
  { re: /ups\./i, carrier: "UPS", days: 3 },
  { re: /post\.ch|swisspost/i, carrier: "Poste suisse", days: 2 },
  { re: /fedex/i, carrier: "FedEx", days: 3 },
  { re: /dpd/i, carrier: "DPD", days: 4 },
  { re: /gls/i, carrier: "GLS", days: 4 },
  { re: /hermes|evri/i, carrier: "Hermes", days: 5 },
];

/** Pure: the parcel numbers a text names, best guess first. `skip`: codes that are not parcels (order number, barcode). */
export function extractTracking(text: string, skip: string[] = []): TrackingGuess[] {
  const clean = text.replace(/ /g, " ");
  const plain = clean.replace(/[\s.-]/g, "");
  const banned = new Set(skip.map((s) => s.replace(/[\s.-]/g, "").toUpperCase()).filter(Boolean));
  const out: TrackingGuess[] = [];
  const push = (tracking: string, carrier: string, days: number) => {
    const key = tracking.replace(/[\s.-]/g, "").toUpperCase();
    if (!key || banned.has(key) || out.some((o) => o.tracking.replace(/[\s.-]/g, "").toUpperCase() === key)) return;
    // A parcel number has digits: "tracking details" is not one.
    if (!/\d/.test(key)) return;
    // A barcode (12 to 14 digits) is never a parcel unless its carrier is named.
    if (carrier === "inconnu" && /^\d{12,14}$/.test(key)) return;
    out.push({ tracking: tracking.trim(), carrier, days });
  };
  for (const m of clean.matchAll(TRACK_URL)) {
    const host = HOSTS.find((h) => h.re.test(m[1]));
    const number = decodeURIComponent(m[2]).replace(/[,;]+$/, "");
    if (host) push(number, host.carrier, host.days);
    else if (/^[0-9A-Z]{8,30}$/.test(number)) push(number, "inconnu", 5);
  }
  for (const c of CARRIERS) {
    if (c.needs && !c.needs.test(clean)) continue;
    for (const m of clean.matchAll(c.re)) push(m[0], c.carrier, c.days);
    if (c.carrier === "Poste suisse" && !c.needs) for (const m of plain.matchAll(/\b99\d{16}\b/g)) push(m[0], c.carrier, c.days);
  }
  for (const m of clean.matchAll(GENERIC)) push(m[1].replace(/[.,;:)]+$/, ""), "inconnu", 5);
  return out;
}

/**
 * What the suppliers write when a parcel is delivered, sent, or the order is cancelled (FR, EN, DE). StockX, for
 * one: "🎉 Commande en livraison Xpress livrée : …", "🎉 Les articles commandés auprès de … sont arrivés !",
 * "✅ Vérifié et expédié : …", "👍 Commande confirmée : …" (which says nothing about the parcel).
 * "livraison" alone is the service, not the event: only "livrée" is a delivery.
 */
// `\b` knows no accents (é is not a word character to a regex): a word ending in é is closed with (?![a-zà-ÿ]) instead.
const DELIVERED = /(?:\blivr[ée]e?s?(?![a-zà-ÿ])|\b(?:est|sont|vient d[’']être|viennent d[’']être) arriv[ée]e?s?(?![a-zà-ÿ])|\bdelivered\b|\b(?:has|have) arrived\b|\b(?:zugestellt|ausgeliefert|angekommen|geliefert)\b|\bcolis (?:remis|d[ée]pos[ée]e?s?)(?![a-zà-ÿ]))/i;
const SHIPPED = /(?:\bexp[ée]di[ée]e?s?(?![a-zà-ÿ])|\ben route\b|\ben chemin\b|\bshipped\b|\bon its way\b|\bis on the way\b|\b(?:versandt|verschickt|versendet|unterwegs)\b|\bversandbest[äa]tigung\b|\bshipping confirmation\b|\bconfirmation d[’']exp[ée]dition(?![a-zà-ÿ]))/i;
/** In a subject, one word is enough; in a body it must be said of the order (a footer talks of refunds in general). */
// StockX ends a failed purchase with "Refund Issued: …" (after "We're Finding a New Seller…"): a refund is a cancellation.
const CANCELLED_SUBJECT = /(?:\bannul[ée]e?s?(?![a-zà-ÿ])|\bannulation\b|\bcancell?ed\b|\bcancellation\b|\bstorniert\b|\bstornierung\b|\brefund(?:ed| issued)\b|\brembours[ée]e?s?\b|\bremboursement (?:effectu[ée]|[ée]mis|envoy[ée])\b|\br[üu]ckerstattung\b)/i;
const CANCELLED_BODY = /(?:(?:commande|order|bestellung|achat|purchase)[^.!?]{0,60}(?:annul[ée]e?s?|cancell?ed|storniert)(?![a-zà-ÿ])|(?:a [ée]t[ée] annul[ée]e?s?|has been cancell?ed|was cancell?ed|wurde storniert)(?![a-zà-ÿ]))/i;

/**
 * StockX writes "arrived" when the seller's parcel reaches its verification centre: that is not our delivery.
 * A mail about that stage says nothing about the parcel to us.
 */
const AT_STOCKX = /(?:v[ée]rification en cours|verification in progress|being verified|wird (?:gepr[üu]ft|verifiziert)|(?:arriv[ée]e?s?|arrived|angekommen)[^.!?]{0,60}(?:v[ée]rification|verification|authenti|centre|center|chez stockx|at stockx|bei stockx))/i;

/**
 * Pure: the supplier's word on the parcel, read in the subject first (the clearest), then in the start of the
 * body. "Delivered" wins over "shipped" when both appear (the body of a delivery mail recalls the shipping).
 */
export function readMailStatus(subject: string | null | undefined, text: string | null | undefined): MailStatusKind | null {
  const head = String(subject ?? "").replace(/\s+/g, " ").trim();
  const body = String(text ?? "").replace(/\s+/g, " ").slice(0, 600);
  if (AT_STOCKX.test(head) || (!DELIVERED.test(head) && AT_STOCKX.test(body))) return null;
  if (head) {
    if (DELIVERED.test(head)) return "DELIVERED";
    if (CANCELLED_SUBJECT.test(head)) return "CANCELLED";
    if (SHIPPED.test(head)) return "SHIPPED";
  }
  if (body) {
    if (DELIVERED.test(body)) return "DELIVERED";
    if (SHIPPED.test(body)) return "SHIPPED";
    if (CANCELLED_BODY.test(body)) return "CANCELLED";
  }
  return null;
}

const MONTHS: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  janvier: 0, fevrier: 1, mars: 2, avril: 3, mai: 4, juin: 5, juillet: 6, aout: 7, septembre: 8, octobre: 9, novembre: 10, decembre: 11,
  januar: 0, februar: 1, marz: 2, april_: 3, juni: 5, juli: 6, oktober: 9, dezember: 11,
};
const PROMISE = /(?:arrive(?: to you)? by|expected (?:delivery|by)|livraison (?:pr[ée]vue|estim[ée]e)(?: le| d['’]ici le| pour le)?|d['’]ici le|arrivera (?:le|d['’]ici le)|voraussichtlich(?:e Lieferung)?(?: am| bis)?)\s*:?\s*(?:(?:[a-zéû]+,?\s+)?(\d{1,2})(?:er)?\s+([a-zéû]+)\.?\s+(\d{4})|([a-z]+)\s+(\d{1,2}),?\s+(\d{4})|(\d{1,2})[./](\d{1,2})[./](\d{4}))/i;

/** Pure: the delivery date a supplier promises in a mail ("expected to arrive to you by November 26, 2026"), as a UTC noon date. */
export function readMailEta(text: string | null | undefined): Date | null {
  const m = PROMISE.exec(String(text ?? "").replace(/\s+/g, " "));
  if (!m) return null;
  const month = (name: string) => MONTHS[name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")];
  let y: number, mo: number | undefined, d: number;
  if (m[1]) [d, mo, y] = [Number(m[1]), month(m[2]), Number(m[3])];
  else if (m[4]) [d, mo, y] = [Number(m[5]), month(m[4]), Number(m[6])];
  else [d, mo, y] = [Number(m[7]), Number(m[8]) - 1, Number(m[9])];
  if (mo === undefined || !(d >= 1 && d <= 31) || !(y >= 2020 && y <= 2100)) return null;
  const date = new Date(Date.UTC(y, mo, d, 12));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function mailboxConfigured(): boolean {
  return Boolean(String(process.env.STOCKX_OTP_IMAP_USER ?? "").trim() && String(process.env.STOCKX_OTP_IMAP_PASSWORD ?? "").trim());
}

async function withMailbox<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: String(process.env.STOCKX_OTP_IMAP_HOST ?? "").trim() || "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: String(process.env.STOCKX_OTP_IMAP_USER ?? "").trim(), pass: String(process.env.STOCKX_OTP_IMAP_PASSWORD ?? "").replace(/\s+/g, "") },
    logger: false,
  });
  await client.connect();
  // The suppliers' mails are filed under labels and leave the inbox: read the folder that holds everything.
  const boxes = await client.list().catch(() => []);
  const everything = boxes.find((b) => b.specialUse === "\\All")?.path ?? "INBOX";
  const lock = await client.getMailboxLock(everything);
  try {
    return await fn(client);
  } finally {
    lock.release();
    await client.logout().catch(() => null);
  }
}

const addr = (list: unknown): string | null => {
  const first = Array.isArray(list) ? (list[0] as { address?: string; name?: string } | undefined) : null;
  return first?.address ?? first?.name ?? null;
};

/** Our own mails (the daily recap, a reply we sent) name purchases too: they are not the supplier's word. */
function ownMail(from: string | null, subject: string | null): boolean {
  if (/^\s*(?:re:\s*)?\[resell\b/i.test(subject ?? "")) return true;
  const f = (from ?? "").toLowerCase();
  const user = String(process.env.STOCKX_OTP_IMAP_USER ?? "").trim().toLowerCase();
  if (user && f === user) return true;
  const own = String(process.env.ORDERBOOK_MAIL_OWN_DOMAINS ?? "resell-lausanne.ch")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return own.some((d) => f.endsWith(`@${d}`));
}

/**
 * The mails that name this purchase, newest first: the first parcel number found, and the newest word on the
 * parcel (delivered / shipped / cancelled). Stops as soon as both are known.
 */
async function searchClient(client: ImapFlow, opts: { supplierRef: string; since: Date; skip?: string[]; limit?: number; wantTracking?: boolean }): Promise<MailSearch> {
  const ref = opts.supplierRef.trim();
  if (ref.length < 4) return { hit: null, status: null, eta: null, searched: 0, error: "Référence d'achat trop courte pour chercher." };
  const found = await client.search({ since: opts.since, text: ref }, { uid: true });
  const uids = (Array.isArray(found) ? found : []).slice(-(opts.limit ?? 15)).reverse();
  let searched = 0;
  let hit: MailHit | null = null;
  let status: MailStatus | null = null;
  let eta: Date | null = null;
  const wantTracking = opts.wantTracking !== false;
  for (const uid of uids) {
    if ((hit || !wantTracking) && status && eta) break;
    const message = await client.fetchOne(String(uid), { uid: true, envelope: true, source: true }, { uid: true });
    if (!message || !message.source) continue;
    const from = addr(message.envelope?.from);
    if (ownMail(from, message.envelope?.subject ?? null)) continue;
    searched += 1;
    const parsed = await simpleParser(message.source);
    const html = typeof parsed.html === "string" ? parsed.html.replace(/<[^>]+>/g, " ") : "";
    const text = parsed.text ?? html;
    const content = `${parsed.subject ?? ""}\n${parsed.text ?? ""}\n${html}`;
    if (!content.toLowerCase().includes(ref.toLowerCase())) continue;
    const at = message.envelope?.date ? new Date(message.envelope.date) : null;
    if (!status) {
      const kind = readMailStatus(parsed.subject, text);
      if (kind) status = { kind, subject: parsed.subject ?? null, from, at };
    }
    if (!eta) eta = readMailEta(text);
    if (!hit && wantTracking) {
      const guesses = extractTracking(content, [ref, ...(opts.skip ?? [])]);
      if (guesses.length) hit = { ...guesses[0], others: guesses.slice(1, 4), subject: parsed.subject ?? null, from, at };
    }
  }
  return { hit, status, eta, searched, error: null };
}

export async function findTrackingInMail(opts: { supplierRef: string; since: Date; skip?: string[]; wantTracking?: boolean }): Promise<MailSearch> {
  if (!mailboxConfigured()) return { hit: null, status: null, eta: null, searched: 0, error: "Boîte mail de commande non configurée sur ce serveur." };
  try {
    return await withMailbox((client) => searchClient(client, opts));
  } catch (err) {
    return { hit: null, status: null, eta: null, searched: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

const DAY = 86_400_000;
const sinceFor = (u: Pick<BookUnit, "purchasedAt" | "orderedAt">, now: Date) => new Date(Math.max((u.purchasedAt ?? u.orderedAt).getTime() - 2 * DAY, now.getTime() - 60 * DAY));
const frDate = (d: Date) => d.toLocaleDateString("fr-CH", { timeZone: "Europe/Zurich" });
const who = (m: { from: string | null; subject: string | null }) => `${m.from ? ` (${m.from})` : ""}${m.subject ? ` : « ${m.subject.slice(0, 80)} »` : ""}`;

/**
 * Writes what the mails say into the book: the parcel number (and a delivery estimate when none was promised),
 * and the arrival when the supplier said "delivered". Returns what changed, in words.
 */
async function learn(db: BookDb, u: BookUnit, r: MailSearch, actor: string | null, now: Date): Promise<{ unit: BookUnit; said: string[] }> {
  const said: string[] = [];
  let unit = u;
  const newTracking = r.hit && !u.tracking ? r.hit : null;
  const delivered = r.status?.kind === "DELIVERED" && u.state !== "ARRIVED" && ["ORDERED", "BOUGHT", "IN_TRANSIT"].includes(u.state) ? r.status : null;
  // The supplier's promised date beats a carrier's usual delay; the channel's own promise, when there is one, stands.
  const promised = !u.eta && r.eta ? r.eta : null;
  // The supplier cancelled: the purchase falls through, the line goes back to "to buy" (the newest mail wins).
  if (r.status?.kind === "CANCELLED" && !u.supplyCancelledAt && ["ORDERED", "BOUGHT", "IN_TRANSIT"].includes(u.state)) {
    unit = await cancelUnitSupply(db, { unitId: u.id, actor, note: `Annulée selon le mail du fournisseur${r.status.at ? ` du ${frDate(r.status.at)}` : ""}${who(r.status)}.` }, now);
    said.push(`annulée${r.status.at ? ` le ${frDate(r.status.at)}` : ""} selon le fournisseur`);
    return { unit, said };
  }
  if (!newTracking && !delivered && !promised) return { unit, said };
  const base = newTracking?.at ?? now;
  const notes: string[] = [];
  if (newTracking) {
    notes.push(`Suivi ${newTracking.carrier} trouvé dans la boîte mail de commande${who(newTracking)}.${newTracking.others.length ? ` Autres numéros vus dans ce mail : ${newTracking.others.map((o) => `${o.tracking} (${o.carrier})`).join(", ")}.` : ""}`);
    said.push(`colis ${newTracking.carrier} ${newTracking.tracking}`);
  }
  if (delivered) {
    notes.push(`Livrée selon le mail du fournisseur${delivered.at ? ` du ${frDate(delivered.at)}` : ""}${who(delivered)}. À chercher au dépôt : elle n'a pas été scannée.`);
    said.push(`livrée${delivered.at ? ` le ${frDate(delivered.at)}` : ""} selon le fournisseur, pas scannée chez nous`);
  }
  if (promised && !delivered) {
    notes.push(`Livraison promise par le fournisseur pour le ${frDate(promised)} (mail de confirmation).`);
    said.push(`livraison promise le ${frDate(promised)}`);
  }
  const eta = promised ?? (newTracking && !u.eta ? new Date(base.getTime() + newTracking.days * DAY) : undefined);
  unit = await setUnitSupply(
    db,
    {
      unitId: u.id,
      source: "MAIL",
      actor,
      ...(newTracking ? { tracking: newTracking.tracking } : {}),
      ...(eta ? { eta } : {}),
      ...(delivered ? { deliveredAt: delivered.at ?? now } : {}),
      note: notes.join(" "),
    },
    now
  );
  return { unit, said };
}

export type MailLookupResult = { ok: boolean; message: string; hit: MailHit | null; status: MailStatus | null; unit?: BookUnit };

/** One pair, on a person's request: reads the mails about its purchase and writes what they say. */
export async function lookupUnitTracking(db: BookDb, unitId: string, actor: string | null, now: Date = new Date()): Promise<MailLookupResult> {
  const u = await db.orderBookUnit.findUniqueOrThrow({ where: { id: unitId } });
  if (!u.supplierRef) return { ok: false, message: "Pas de référence d'achat sur cette paire : rien à chercher dans les mails.", hit: null, status: null };
  const r = await findTrackingInMail({ supplierRef: u.supplierRef, since: sinceFor(u, now), skip: [u.gtin ?? "", u.orderRef, u.channelOrderId ?? ""], wantTracking: !u.tracking });
  if (r.error) return { ok: false, message: r.error, hit: null, status: null };
  const { unit, said } = await learn(db, u, r, actor, now);
  if (said.length) return { ok: true, message: `Mails lus : ${said.join(" ; ")}${unit.eta && !u.eta ? `, livraison estimée le ${frDate(unit.eta)}` : ""}.`, hit: r.hit, status: r.status, unit };
  if (!r.searched) return { ok: false, message: "Aucun mail ne parle de cet achat pour le moment.", hit: null, status: null };
  const word = r.status ? ` Dernier mail : ${r.status.kind === "DELIVERED" ? "livrée" : r.status.kind === "SHIPPED" ? "expédiée" : "annulée"}${r.status.at ? ` le ${frDate(r.status.at)}` : ""}.` : "";
  return { ok: false, message: `Rien de neuf dans les mails.${word}`, hit: r.hit, status: r.status };
}

/**
 * The purchases StockX no longer lists (neither pending nor history): its mails are the only word left on them.
 * One mailbox session; arrival and cancellation are written like any other mail lookup.
 */
export async function learnFromMail(db: BookDb, units: BookUnit[], now: Date = new Date()): Promise<{ said: string[]; error: string | null }> {
  const said: string[] = [];
  if (!units.length || !mailboxConfigured()) return { said, error: null };
  try {
    await withMailbox(async (client) => {
      for (const u of units) {
        const r = await searchClient(client, { supplierRef: u.supplierRef!, since: sinceFor(u, now), wantTracking: false });
        const got = await learn(db, u, r, null, now);
        if (got.said.length) said.push(`${u.orderRef} · ${u.productName} : ${got.said.join(" ; ")} (mail).`);
      }
    });
    return { said, error: null };
  } catch (err) {
    return { said, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * By itself: the purchases that still miss a parcel number (bought, 2 days or more), and those whose promised
 * delivery is past (late): one mailbox session, a few at a time, express and oldest first.
 */
export async function sweepMailTracking(db: BookDb, now: Date = new Date(), limit = 20): Promise<{ looked: number; found: number; error: string | null }> {
  if (!mailboxConfigured()) return { looked: 0, found: 0, error: "mailbox not configured" };
  const recent = { gte: new Date(now.getTime() - 60 * DAY) };
  const candidates = await db.orderBookUnit.findMany({
    where: {
      supplierRef: { not: null },
      orderedAt: recent,
      OR: [
        { state: "BOUGHT", tracking: null, purchasedAt: { lte: new Date(now.getTime() - 2 * DAY) } },
        { state: { in: ["BOUGHT", "IN_TRANSIT"] }, eta: { lt: new Date(now.getTime() - DAY) } },
      ],
    },
    orderBy: [{ express: "desc" }, { orderedAt: "asc" }],
    take: limit,
  });
  if (!candidates.length) return { looked: 0, found: 0, error: null };
  let found = 0;
  try {
    await withMailbox(async (client) => {
      for (const u of candidates) {
        const r = await searchClient(client, { supplierRef: u.supplierRef!, since: sinceFor(u, now), skip: [u.gtin ?? "", u.orderRef, u.channelOrderId ?? ""], wantTracking: !u.tracking });
        const { said } = await learn(db, u, r, null, now);
        if (said.length) found += 1;
      }
    });
    return { looked: candidates.length, found, error: null };
  } catch (err) {
    return { looked: candidates.length, found, error: err instanceof Error ? err.message : String(err) };
  }
}

export function startMailTrackingLoop(): void {
  if (process.env.ORDERBOOK_MAIL_TRACKING !== "1") {
    console.info("[orderbook-mail] off (set ORDERBOOK_MAIL_TRACKING=1 to read the order mailbox for parcel numbers and deliveries)");
    return;
  }
  if (!mailboxConfigured()) {
    console.warn("[orderbook-mail] on, but STOCKX_OTP_IMAP_USER/PASSWORD are missing: nothing will be read");
    return;
  }
  const intervalMs = Math.max(Number(process.env.ORDERBOOK_MAIL_TRACKING_INTERVAL_MS ?? 30 * 60_000) || 0, 5 * 60_000);
  const tick = async () => {
    try {
      if (!(await bookTablesExist(prisma))) return;
      const r = await sweepMailTracking(prisma);
      if (!r.error) touch("mail");
      if (r.looked) console.info("[orderbook-mail] swept", r);
    } catch (err) {
      console.error("[orderbook-mail] run failed", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void tick(), intervalMs).unref?.();
    }
  };
  console.info("[orderbook-mail] loop start", { intervalMs });
  setTimeout(() => void tick(), 90_000).unref?.();
}
