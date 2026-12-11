/**
 * Gmail proof of a StockX purchase. Used after "Place Order clicked, no order number":
 * the StockX buying API can lag, the confirmation mail ("Commande confirmée : <title>" /
 * "Order Confirmed: <title>") arrives within ~1 min. Never re-click Place Order without
 * checking this first.
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const ORDER_NUM = /\b0[13]-[A-Z0-9]{10}\b/;

export function titleTokens(title: string): string[] {
  return title
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
}

/** Subject/body must contain most title tokens. Pure, tested. */
export function mailMatchesTitle(subject: string, body: string, title: string): boolean {
  const tokens = titleTokens(title).slice(0, 6);
  if (tokens.length === 0) return false;
  const hay = `${subject}\n${body}`.toLowerCase();
  const hit = tokens.filter((t) => hay.includes(t)).length;
  return hit >= Math.max(2, Math.ceil(tokens.length * 0.7));
}

export function isConfirmationSubject(subject: string): boolean {
  return /commande (en livraison \w+ )?confirm|order confirmed|xpress.*confirm/i.test(subject);
}

export type GmailProof =
  | { kind: "found"; orderNumber: string | null; subject: string }
  | { kind: "none" }
  | { kind: "unavailable"; detail: string };

/** A Gmail server that never answers must not freeze the buyer (2026-12-11: stuck 02:59→03:08 after a paid_no_number). */
export const GMAIL_PROOF_DEADLINE_MS = 45_000;

export async function findStockxConfirmationMail(
  title: string,
  sinceMs: number,
  deadlineMs = GMAIL_PROOF_DEADLINE_MS,
  exclude?: ReadonlySet<string>
): Promise<GmailProof> {
  const user = String(process.env.STOCKX_OTP_IMAP_USER ?? "").trim();
  const pass = String(process.env.STOCKX_OTP_IMAP_PASSWORD ?? "").replace(/\s+/g, "");
  if (!user || !pass) return { kind: "unavailable", detail: "no imap creds" };
  const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user, pass }, logger: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<GmailProof>((resolve) => {
    timer = setTimeout(() => {
      try {
        client.close();
      } catch {
        /* socket already gone */
      }
      resolve({ kind: "unavailable", detail: `imap timeout after ${Math.round(deadlineMs / 1000)}s` });
    }, deadlineMs);
  });
  try {
    return await Promise.race([readConfirmationMail(client, title, sinceMs, exclude), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function readConfirmationMail(
  client: ImapFlow,
  title: string,
  sinceMs: number,
  exclude?: ReadonlySet<string>
): Promise<GmailProof> {
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = await client.search({ since: new Date(sinceMs - 3600_000), from: "stockx" });
      for (const uid of (uids || []).slice(-200).reverse()) {
        const m = await client.fetchOne(uid, { source: true, internalDate: true });
        if (!m || !m.source) continue;
        if (m.internalDate && new Date(m.internalDate).getTime() < sinceMs - 60_000) continue;
        const p = await simpleParser(m.source);
        const subject = p.subject || "";
        if (!isConfirmationSubject(subject)) continue;
        const body = String(p.text || "").slice(0, 4000);
        if (!mailMatchesTitle(subject, body, title)) continue;
        const orderNumber = body.match(ORDER_NUM)?.[0] ?? subject.match(ORDER_NUM)?.[0] ?? null;
        // Same product, other unit/order already linked: that mail proves an earlier buy, not this one.
        if (orderNumber && exclude?.has(orderNumber)) continue;
        return { kind: "found", orderNumber, subject };
      }
      return { kind: "none" };
    } finally {
      lock.release();
    }
  } catch (e) {
    return { kind: "unavailable", detail: String((e as Error)?.message || e).slice(0, 160) };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

/** Poll Gmail up to `tries` times (mail lag). Stops early on found. */
export async function waitForStockxConfirmationMail(
  title: string,
  sinceMs: number,
  tries = 6,
  everyMs = 15_000,
  exclude?: ReadonlySet<string>
): Promise<GmailProof> {
  let last: GmailProof = { kind: "none" };
  for (let i = 0; i < tries; i += 1) {
    last = await findStockxConfirmationMail(title, sinceMs, GMAIL_PROOF_DEADLINE_MS, exclude);
    if (last.kind === "found") return last;
    if (last.kind === "unavailable") return last;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, everyMs));
  }
  return last;
}
