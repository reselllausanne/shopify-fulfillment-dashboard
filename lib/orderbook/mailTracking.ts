import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { prisma } from "@/app/lib/prisma";
import { bookTablesExist, setUnitSupply, type BookDb, type BookUnit } from "./book";

/**
 * The order mailbox (the address used at checkout everywhere) receives the suppliers' shipping mails. For a
 * purchase a person entered with its order number, this looks for that number in the mails and reads the
 * carrier's parcel number next to it; the pair becomes "in transit" with an estimated delivery.
 *
 *   STOCKX_OTP_IMAP_USER / STOCKX_OTP_IMAP_PASSWORD   the mailbox (same as the StockX code reader)
 *   ORDERBOOK_MAIL_TRACKING=1                         also look by itself, every ORDERBOOK_MAIL_TRACKING_INTERVAL_MS
 *                                                     (default 30 min); off by default: a screen asks for one pair
 */

export type TrackingGuess = { tracking: string; carrier: string; days: number };
export type MailHit = TrackingGuess & { subject: string | null; from: string | null; at: Date | null; /** Other numbers the same mail names, for a person to judge. */ others: TrackingGuess[] };
export type MailSearch = { hit: MailHit | null; searched: number; error: string | null };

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
  const clean = text.replace(/ /g, " ");
  const plain = clean.replace(/[\s.-]/g, "");
  const banned = new Set(skip.map((s) => s.replace(/[\s.-]/g, "").toUpperCase()).filter(Boolean));
  const out: TrackingGuess[] = [];
  const push = (tracking: string, carrier: string, days: number) => {
    const key = tracking.replace(/[\s.-]/g, "").toUpperCase();
    if (!key || banned.has(key) || out.some((o) => o.tracking.replace(/[\s.-]/g, "").toUpperCase() === key)) return;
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

export function mailboxConfigured(): boolean {
  return Boolean(String(process.env.STOCKX_OTP_IMAP_USER ?? "").trim() && String(process.env.STOCKX_OTP_IMAP_PASSWORD ?? "").trim());
}

async function withMailbox<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: String(process.env.STOCKX_OTP_IMAP_HOST ?? "imap.gmail.com"),
    port: 993,
    secure: true,
    auth: { user: String(process.env.STOCKX_OTP_IMAP_USER ?? "").trim(), pass: String(process.env.STOCKX_OTP_IMAP_PASSWORD ?? "").replace(/\s+/g, "") },
    logger: false,
  });
  await client.connect();
  const lock = await client.getMailboxLock("INBOX");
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

/** The mails that name this purchase, newest first, read for a parcel number. */
async function searchClient(client: ImapFlow, opts: { supplierRef: string; since: Date; skip?: string[]; limit?: number }): Promise<MailSearch> {
  const ref = opts.supplierRef.trim();
  if (ref.length < 4) return { hit: null, searched: 0, error: "Référence d'achat trop courte pour chercher." };
  const found = await client.search({ since: opts.since, text: ref }, { uid: true });
  const uids = (Array.isArray(found) ? found : []).slice(-(opts.limit ?? 15)).reverse();
  let searched = 0;
  for (const uid of uids) {
    const message = await client.fetchOne(String(uid), { uid: true, envelope: true, source: true }, { uid: true });
    if (!message || !message.source) continue;
    searched += 1;
    const parsed = await simpleParser(message.source);
    const html = typeof parsed.html === "string" ? parsed.html.replace(/<[^>]+>/g, " ") : "";
    const content = `${parsed.subject ?? ""}\n${parsed.text ?? ""}\n${html}`;
    if (!content.toLowerCase().includes(ref.toLowerCase())) continue;
    const guesses = extractTracking(content, [ref, ...(opts.skip ?? [])]);
    if (!guesses.length) continue;
    const at = message.envelope?.date ? new Date(message.envelope.date) : null;
    return { hit: { ...guesses[0], others: guesses.slice(1, 4), subject: parsed.subject ?? null, from: addr(message.envelope?.from), at }, searched, error: null };
  }
  return { hit: null, searched, error: null };
}

export async function findTrackingInMail(opts: { supplierRef: string; since: Date; skip?: string[] }): Promise<MailSearch> {
  if (!mailboxConfigured()) return { hit: null, searched: 0, error: "Boîte mail de commande non configurée sur ce serveur." };
  try {
    return await withMailbox((client) => searchClient(client, opts));
  } catch (err) {
    return { hit: null, searched: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

const DAY = 86_400_000;
const sinceFor = (u: Pick<BookUnit, "purchasedAt" | "orderedAt">, now: Date) => new Date(Math.max((u.purchasedAt ?? u.orderedAt).getTime() - 2 * DAY, now.getTime() - 60 * DAY));

/** Writes what a hit says into the book: the parcel number, and a delivery estimate when none was promised. */
async function learn(db: BookDb, u: BookUnit, hit: MailHit, actor: string | null, now: Date): Promise<BookUnit> {
  const base = hit.at ?? now;
  return setUnitSupply(db, {
    unitId: u.id,
    source: "MAIL",
    actor,
    tracking: hit.tracking,
    ...(u.eta ? {} : { eta: new Date(base.getTime() + hit.days * DAY) }),
    note: `Suivi ${hit.carrier} trouvé dans la boîte mail de commande${hit.from ? ` (${hit.from})` : ""}${hit.subject ? ` : « ${hit.subject.slice(0, 80)} »` : ""}.${hit.others.length ? ` Autres numéros vus dans ce mail : ${hit.others.map((o) => `${o.tracking} (${o.carrier})`).join(", ")}.` : ""}`,
  }, now);
}

export type MailLookupResult = { ok: boolean; message: string; hit: MailHit | null; unit?: BookUnit };

/** One pair, on a person's request: finds the parcel number of its purchase in the mails and writes it. */
export async function lookupUnitTracking(db: BookDb, unitId: string, actor: string | null, now: Date = new Date()): Promise<MailLookupResult> {
  const u = await db.orderBookUnit.findUniqueOrThrow({ where: { id: unitId } });
  if (!u.supplierRef) return { ok: false, message: "Pas de référence d'achat sur cette paire : rien à chercher dans les mails.", hit: null };
  if (u.tracking) return { ok: false, message: `Cette paire a déjà un numéro de colis (${u.tracking}).`, hit: null };
  const r = await findTrackingInMail({ supplierRef: u.supplierRef, since: sinceFor(u, now), skip: [u.gtin ?? "", u.orderRef, u.channelOrderId ?? ""] });
  if (r.error) return { ok: false, message: r.error, hit: null };
  if (!r.hit) return { ok: false, message: r.searched ? `${r.searched} mail(s) parlent de cet achat, aucun ne donne de numéro de colis.` : "Aucun mail ne parle de cet achat pour le moment.", hit: null };
  const unit = await learn(db, u, r.hit, actor, now);
  return { ok: true, message: `Colis ${r.hit.carrier} ${r.hit.tracking} trouvé dans les mails${unit.eta ? `, livraison estimée le ${unit.eta.toLocaleDateString("fr-CH", { timeZone: "Europe/Zurich" })}` : ""}.`, hit: r.hit, unit };
}

/** Every purchase entered by hand that still has no parcel number, looked up in one mailbox session. */
export async function sweepMailTracking(db: BookDb, now: Date = new Date(), limit = 20): Promise<{ looked: number; found: number; error: string | null }> {
  if (!mailboxConfigured()) return { looked: 0, found: 0, error: "mailbox not configured" };
  const candidates = await db.orderBookUnit.findMany({
    where: { state: "BOUGHT", tracking: null, supplierRef: { not: null }, supplySource: { in: ["OPERATOR", "MAIL"] }, orderedAt: { gte: new Date(now.getTime() - 60 * DAY) } },
    orderBy: [{ express: "desc" }, { purchasedAt: "asc" }],
    take: limit,
  });
  if (!candidates.length) return { looked: 0, found: 0, error: null };
  let found = 0;
  try {
    await withMailbox(async (client) => {
      for (const u of candidates) {
        const r = await searchClient(client, { supplierRef: u.supplierRef!, since: sinceFor(u, now), skip: [u.gtin ?? "", u.orderRef, u.channelOrderId ?? ""] });
        if (r.hit) {
          await learn(db, u, r.hit, null, now);
          found += 1;
        }
      }
    });
    return { looked: candidates.length, found, error: null };
  } catch (err) {
    return { looked: candidates.length, found, error: err instanceof Error ? err.message : String(err) };
  }
}

export function startMailTrackingLoop(): void {
  if (process.env.ORDERBOOK_MAIL_TRACKING !== "1") {
    console.info("[orderbook-mail] off (set ORDERBOOK_MAIL_TRACKING=1 to look for parcel numbers in the order mailbox)");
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
