import { prisma } from "@/app/lib/prisma";
import { getMailer } from "@/app/lib/mailer";
import { mailLanguageFromEmailDomain, mailLanguageFromLocale, type MailLanguage } from "@/app/lib/mailer/language";
import { buildFounderNoteMail } from "@/app/lib/mailer/templates/founderNote";
import { zurichParts } from "@/lib/alerts/time";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";

/**
 * The founder's note: one written thank-you, a few hours after a customer's FIRST order, never again for
 * that address. Runs inside the background worker (scripts/workers/opsBackgroundWorker.ts).
 *
 *   FOUNDER_NOTE=off (default)   nothing
 *   FOUNDER_NOTE=dry             only reports who would get it (journal "founder-note")
 *   FOUNDER_NOTE=on              sends
 *   FOUNDER_NOTE_DELAY_HOURS=3   how long after the order
 *   FOUNDER_NOTE_MAX=20          most notes per pass
 *
 * Orders older than 48 hours are never picked up, so switching it on does not write to old customers.
 * The "already written" memory is one StockxOrderAlert row per address (scope "customer-mail").
 */

export type FounderNoteMode = "off" | "dry" | "on";
export type FounderNoteConfig = { mode: FounderNoteMode; delayHours: number; max: number };

export const FOUNDER_NOTE_SCOPE = "customer-mail";
export const FOUNDER_NOTE_TYPE = "FOUNDER_NOTE";
const WINDOW_HOURS = 48;

export function founderNoteConfig(env: Record<string, string | undefined> = process.env): FounderNoteConfig {
  const raw = String(env.FOUNDER_NOTE || "").trim().toLowerCase();
  const mode: FounderNoteMode = raw === "on" || raw === "1" ? "on" : raw === "dry" ? "dry" : "off";
  const num = (v: string | undefined, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    mode,
    delayHours: num(env.FOUNDER_NOTE_DELAY_HOURS, 3, 1, 24),
    max: num(env.FOUNDER_NOTE_MAX, 20, 1, 100),
  };
}

export type FounderNoteOrder = {
  name: string;
  createdAt: string;
  email: string | null;
  customerLocale: string | null;
  test: boolean;
  cancelledAt: string | null;
  financialStatus: string | null;
  customer: { numberOfOrders: string | number | null; firstName: string | null } | null;
};

export type FounderNoteCandidate = { email: string; firstName: string | null; orderName: string; lang: MailLanguage };

/** Pure: which of these orders earn the note right now. One candidate per address, the earliest order. */
export function pickFounderNoteCandidates(
  orders: FounderNoteOrder[],
  now: Date,
  delayHours: number
): FounderNoteCandidate[] {
  const latest = now.getTime() - delayHours * 3_600_000;
  const earliest = now.getTime() - WINDOW_HOURS * 3_600_000;
  const seen = new Set<string>();
  const out: FounderNoteCandidate[] = [];
  const sorted = [...orders].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const o of sorted) {
    const at = Date.parse(o.createdAt);
    const email = String(o.email || "").trim().toLowerCase();
    if (!email || !Number.isFinite(at) || at > latest || at < earliest) continue;
    if (o.test || o.cancelledAt) continue;
    if (!["PAID", "PARTIALLY_PAID"].includes(String(o.financialStatus || "").toUpperCase())) continue;
    // A first order only: the customer has exactly one order on record.
    if (Number(o.customer?.numberOfOrders) !== 1) continue;
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({
      email,
      firstName: o.customer?.firstName ?? null,
      orderName: o.name,
      lang: mailLanguageFromLocale(o.customerLocale) ?? mailLanguageFromEmailDomain(email),
    });
  }
  return out;
}

const ORDERS_QUERY = /* GraphQL */ `
  query FounderNoteOrders($q: String!) {
    orders(first: 100, sortKey: CREATED_AT, query: $q) {
      nodes {
        name
        createdAt
        email
        customerLocale
        test
        cancelledAt
        displayFinancialStatus
        customer {
          numberOfOrders
          firstName
        }
      }
    }
  }
`;

type OrdersResult = {
  orders: {
    nodes: Array<Omit<FounderNoteOrder, "financialStatus"> & { displayFinancialStatus: string | null }>;
  };
};

export type FounderNotePass = { mode: FounderNoteMode; considered: number; sent: string[]; wouldSend: string[]; errors: string[] };

export async function runFounderNotePass(cfg: FounderNoteConfig, now: Date = new Date()): Promise<FounderNotePass> {
  const pass: FounderNotePass = { mode: cfg.mode, considered: 0, sent: [], wouldSend: [], errors: [] };
  if (cfg.mode === "off") return pass;
  const since = new Date(now.getTime() - WINDOW_HOURS * 3_600_000).toISOString();
  const result = await shopifyGraphQL<OrdersResult>(ORDERS_QUERY, { q: `created_at:>=${since}` });
  const orders: FounderNoteOrder[] = (result.data?.orders?.nodes ?? []).map((o) => ({
    ...o,
    financialStatus: o.displayFinancialStatus,
  }));
  const candidates = pickFounderNoteCandidates(orders, now, cfg.delayHours);
  pass.considered = candidates.length;
  if (!candidates.length) return pass;

  const already = await prisma.stockxOrderAlert.findMany({
    where: { scope: FOUNDER_NOTE_SCOPE, alertType: FOUNDER_NOTE_TYPE, refKey: { in: candidates.map((c) => c.email) } },
    select: { refKey: true },
  });
  const done = new Set(already.map((r) => r.refKey));

  for (const c of candidates) {
    if (done.has(c.email)) continue;
    if (pass.sent.length + pass.wouldSend.length >= cfg.max) break;
    if (cfg.mode === "dry") {
      pass.wouldSend.push(`${c.orderName} ${c.lang}`);
      continue;
    }
    // Claim first: the unique row is what makes two workers unable to write twice.
    try {
      await prisma.stockxOrderAlert.create({
        data: { scope: FOUNDER_NOTE_SCOPE, alertType: FOUNDER_NOTE_TYPE, refKey: c.email, orderRef: c.orderName, emailTo: c.email },
      });
    } catch {
      continue;
    }
    const mail = buildFounderNoteMail({ lang: c.lang, firstName: c.firstName, orderName: c.orderName });
    const res = await getMailer().sendRawEmail({ to: c.email, subject: mail.subject, textBody: mail.text, htmlBody: mail.html });
    if (res.ok) {
      pass.sent.push(`${c.orderName} ${c.lang}`);
    } else {
      // Not sent: free the claim so the next pass tries again while the order is still in the window.
      await prisma.stockxOrderAlert
        .deleteMany({ where: { scope: FOUNDER_NOTE_SCOPE, alertType: FOUNDER_NOTE_TYPE, refKey: c.email } })
        .catch(() => undefined);
      pass.errors.push(`${c.orderName}: ${res.error.slice(0, 200)}`);
    }
  }
  return pass;
}

export function startFounderNoteLoop(): void {
  const cfg = founderNoteConfig();
  if (cfg.mode === "off") {
    console.info("[founder-note] off (FOUNDER_NOTE unset)");
    return;
  }
  const tickMs = 30 * 60_000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const h = zurichParts(new Date()).hour;
      if (h >= 8 && h < 20) {
        const r = await runFounderNotePass(cfg);
        console.info("[founder-note] pass", { mode: r.mode, considered: r.considered, sent: r.sent.length, wouldSend: r.wouldSend.length, errors: r.errors.length });
        for (const line of [...r.sent, ...r.wouldSend]) console.info("[founder-note]", line);
        for (const e of r.errors) console.error("[founder-note] error", e);
      }
    } catch (err) {
      console.error("[founder-note] pass failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), tickMs).unref?.();
    }
  };
  console.info("[founder-note] loop start", cfg);
  setTimeout(() => void tick(), 180_000).unref?.();
}
