import { prisma } from "@/app/lib/prisma";
import { ddmm } from "@/lib/alerts/time";
import { configFromEnv, decideUnbuyable, type UnbuyableConfig, type UnbuyableDecision, type UnbuyableFacts } from "./decide";
import { ELSEWHERE_PAID_PER_PASS, type FoundElsewhere } from "./elsewhere";

/**
 * One pass of the "unbuyable pair" refund. Every Shopify pair whose StockX buy was cancelled is looked at:
 *  - the customer never got the "looking for another seller" mail → it is sent now (the clock starts there);
 *  - nothing linked again N days after that mail → the line is cancelled and refunded in Shopify (SAV action
 *    CANCEL, journal SavAction, key unbuyable-<unit>), a 10 % code is made, and the customer gets one mail.
 * The SAV can still refund the pair herself when the customer asks: the line is then gone and this pass does
 * nothing more (no second refund, no second mail).
 */

export const UNBUYABLE_JOB = "unbuyable-refund";
/** When this process (worker or script) started: see `since` in decide.ts. */
export const PROCESS_STARTED_AT = new Date();
/** A checkout of the buyer on this order this recent counts as in progress. */
const BUY_IN_PROGRESS_MS = 90 * 60_000;

export type Candidate = {
  unitId: string;
  orderName: string;
  lineRef: string;
  productName: string;
  sizeLabel: string | null;
  supplyCancelledAt: Date;
  matchId: string | null;
  gtin?: string | null;
  sku?: string | null;
  /** Sale price of this pair in CHF (the Shopify line), for the 10 % cap of an offer found elsewhere. */
  saleChf?: number | null;
};

export type LoadedCandidate = { candidate: Candidate; facts: Omit<UnbuyableFacts, "now"> };

export type RefundOutcome = { amount: number; currency: string; mode: string; repeated: boolean };

export type PassDeps = {
  load: () => Promise<LoadedCandidate[]>;
  /** The "seller did not ship, we are looking for another" mail (ORDER_CANCELED). */
  notice: (c: Candidate) => Promise<{ sent: boolean; reason?: string }>;
  refund: (c: Candidate, note: string) => Promise<RefundOutcome>;
  promo: (c: Candidate) => Promise<string>;
  mail: (c: Candidate, refund: { amount: number; currency: string; orderContinues: boolean; promoCode: string | null }) => Promise<{ sent: boolean; reason?: string }>;
  /**
   * One internal note on the order's open « Retard » ticket in Gorgias, once per pair and kind, so the SAV sees the
   * machine has it and does not write too. False when there is no such ticket or it was already noted.
   */
  noteSav: (c: Candidate, kind: "OWNED" | "REFUNDED", text: string) => Promise<boolean>;
  /**
   * The shops of the world, searched for the pair (a stored search of the last 48 h, else a paid one when
   * `allowPaid`). `searched` false: no search could be made this pass. Absent: no search (tests, old callers).
   */
  elsewhere?: (c: Candidate, allowPaid: boolean) => Promise<{ searched: boolean; paid: boolean; found: FoundElsewhere | null }>;
  /** One phone notification per pair and shop when a pair is found elsewhere. */
  alertFound?: (c: Candidate, found: FoundElsewhere) => Promise<void>;
};

export type PassLine = { order: string; pair: string; text: string };

export type PassReport = {
  mode: UnbuyableConfig["mode"];
  at: string;
  considered: number;
  refunded: PassLine[];
  noticed: PassLine[];
  wouldAct: PassLine[];
  waiting: PassLine[];
  people: PassLine[];
  skipped: number;
  errors: PassLine[];
};

const pairOf = (c: Candidate) => `${c.productName}${c.sizeLabel ? ` (${c.sizeLabel})` : ""}`;
const line = (c: Candidate, text: string): PassLine => ({ order: c.orderName, pair: pairOf(c), text });
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const orderNameVariants = (name: string): string[] => {
  const bare = name.replace(/^#/, "");
  return [...new Set([name, bare, `#${bare}`])];
};
const numericId = (gid: string) => String(gid).replace(/^gid:\/\/shopify\/\w+\//, "");

/** The pass on already-loaded facts. Oldest cancellation first; at most cfg.maxPerPass refunds. */
export async function runPass(deps: PassDeps, cfg: UnbuyableConfig, now: Date = new Date()): Promise<PassReport> {
  const report: PassReport = { mode: cfg.mode, at: now.toISOString(), considered: 0, refunded: [], noticed: [], wouldAct: [], waiting: [], people: [], skipped: 0, errors: [] };
  if (cfg.mode === "off") return report;
  const loaded = (await deps.load()).sort((a, b) => a.candidate.supplyCancelledAt.getTime() - b.candidate.supplyCancelledAt.getTime());
  report.considered = loaded.length;
  let refunds = 0;
  let paidLeft = ELSEWHERE_PAID_PER_PASS;
  for (const { candidate: c, facts } of loaded) {
    let d: UnbuyableDecision = decideUnbuyable({ ...facts, now }, cfg);
    // Before any refund (and while waiting for it), the shops of the world are searched once every 48 h.
    if (deps.elsewhere && (d.act === "REFUND" || (d.act === "WAIT" && d.dueAt))) {
      let e: Awaited<ReturnType<NonNullable<PassDeps["elsewhere"]>>> | null = null;
      try {
        e = await deps.elsewhere(c, paidLeft > 0);
        if (e.paid) paidLeft -= 1;
      } catch (err) {
        report.errors.push(line(c, `recherche ailleurs : ${msg(err)}`));
      }
      if (e?.found) {
        d = decideUnbuyable({ ...facts, now, foundElsewhere: e.found }, cfg);
        if (deps.alertFound) await deps.alertFound(c, e.found).catch(() => undefined);
      } else if (d.act === "REFUND" && !e?.searched) {
        // Never refund a pair nobody looked for elsewhere.
        d = { act: "WAIT", reason: "Recherche dans les autres boutiques au prochain passage.", dueAt: d.dueAt };
      }
    }
    if (d.act === "SKIP") {
      report.skipped += 1;
      continue;
    }
    if (d.act === "PERSON") {
      report.people.push(line(c, d.reason));
      continue;
    }
    if (d.act === "WAIT") {
      report.waiting.push(line(c, d.dueAt ? `${d.reason} Remboursement automatique le ${ddmm(d.dueAt)}.` : d.reason));
      if (cfg.mode === "live" && d.dueAt) await noteOwned(deps, c, d.dueAt, report);
      continue;
    }
    if (cfg.mode === "dry") {
      report.wouldAct.push(line(c, d.act === "MAIL_FIRST" ? `mail « on cherche un autre vendeur », puis remboursement le ${ddmm(d.dueAt)}` : "remboursement + mail + code 10 %"));
      continue;
    }
    if (d.act === "MAIL_FIRST") {
      try {
        const m = await deps.notice(c);
        report.noticed.push(line(c, m.sent ? `client prévenu (« on cherche un autre vendeur »), remboursement le ${ddmm(d.dueAt)}` : `mail non envoyé (${m.reason ?? "?"})`));
        if (m.sent) await noteOwned(deps, c, d.dueAt, report);
      } catch (err) {
        report.errors.push(line(c, `mail « on cherche » : ${msg(err)}`));
      }
      continue;
    }
    if (refunds >= cfg.maxPerPass) {
      report.waiting.push(line(c, "À rembourser au prochain passage (plafond par passage atteint)."));
      continue;
    }
    refunds += 1;
    let r: RefundOutcome;
    try {
      r = await deps.refund(c, `Remboursement automatique : aucun achat lié depuis l'annulation du ${ddmm(c.supplyCancelledAt)}.`);
    } catch (err) {
      // A refusal of the shop or of the SAV rules (line already refunded by hand, shipped…): nothing else is done.
      report.errors.push(line(c, msg(err)));
      continue;
    }
    if (r.repeated) {
      report.refunded.push(line(c, `${r.amount.toFixed(2)} ${r.currency} déjà remboursés plus tôt`));
      continue;
    }
    let promoCode: string | null = null;
    let promoText = "";
    try {
      promoCode = await deps.promo(c);
    } catch (err) {
      promoText = `, ${msg(err)}`;
    }
    let mailText: string;
    try {
      const m = await deps.mail(c, { amount: r.amount, currency: r.currency, orderContinues: r.mode === "CANCEL_LINE", promoCode });
      mailText = m.sent ? `, client prévenu par mail${promoCode ? ` (code ${promoCode})` : ""}` : `, mail non envoyé (${m.reason ?? "?"})`;
    } catch (err) {
      mailText = `, mail en échec (${msg(err)})`;
    }
    report.refunded.push(line(c, `${r.amount.toFixed(2)} ${r.currency} remboursés${mailText}${promoText}`));
    await deps
      .noteSav(c, "REFUNDED", `Remboursé automatiquement : ${pairOf(c)}, ${r.amount.toFixed(2)} ${r.currency} le ${ddmm(now)}${mailText ? `${mailText.replace(/^, /, " ; ")}` : ""}. Rien à faire, ne rien écrire au client sur cette paire.`)
      .catch((err) => report.errors.push(line(c, `note Gorgias : ${msg(err)}`)));
  }
  return report;
}

async function noteOwned(deps: PassDeps, c: Candidate, dueAt: Date, report: PassReport): Promise<void> {
  const text =
    `Automatique (paire introuvable) : ${pairOf(c)}. Le client a reçu le mail « le vendeur n'a pas expédié, on cherche un autre vendeur ». ` +
    `Sans achat lié, remboursement + mail + code 10 % automatiques le ${ddmm(dueAt)}. Ne rien écrire au client sur cette paire. ` +
    `S'il demande à être remboursé avant : fiche commande, « Annuler et rembourser » ; rien d'autre ne partira.`;
  await deps.noteSav(c, "OWNED", text).catch((err) => report.errors.push(line(c, `note Gorgias : ${msg(err)}`)));
}

/** The real dependencies: the order book, the SAV actions, the shop's discounts, the delay-mail system. */
export function liveDeps(): PassDeps {
  return {
    load: loadCandidates,
    notice: async (c) => {
      if (!c.matchId) return { sent: false, reason: "pas d'achat lié" };
      const { sendCustomerDelayMail } = await import("@/lib/stockxDelayRebuy/sendCustomer");
      const r = await sendCustomerDelayMail({ orderMatchId: c.matchId, kind: "ORDER_CANCELED" });
      return { sent: Boolean(r.sent), reason: r.skipped ? r.reason : r.error };
    },
    refund: async (c, note) => {
      const { savActions } = await import("@/lib/sav/actionsLive");
      // notifyCustomer false: the customer gets our mail (amount, code), not the shop's refund mail on top.
      const r = await savActions.execute({ orderName: c.orderName, kind: "CANCEL", lineId: numericId(c.lineRef), opKey: `unbuyable-${c.unitId}`, notifyCustomer: false, note }, "admin");
      return { amount: Number(r.action.amount ?? 0), currency: r.action.currency ?? "CHF", mode: String(r.action.mode ?? ""), repeated: r.repeated };
    },
    promo: async (c) => {
      const [{ shopifyGraphQL }, { ensureApologyCode }] = await Promise.all([import("@/lib/shopifyAdmin"), import("./promo")]);
      return ensureApologyCode((q, v, o) => shopifyGraphQL(q, v, o), c.unitId, c.orderName);
    },
    mail: async (c, refund) => {
      if (!c.matchId) return { sent: false, reason: "pas d'achat lié" };
      const { sendCustomerDelayMail } = await import("@/lib/stockxDelayRebuy/sendCustomer");
      const r = await sendCustomerDelayMail({ orderMatchId: c.matchId, kind: "CANCEL_REFUNDED", refund });
      return { sent: Boolean(r.sent), reason: r.skipped ? r.reason : r.error };
    },
    noteSav: async (c, kind, text) => {
      if (!c.matchId) return false;
      // Once per pair and kind, across restarts: the same ledger as the customer mails.
      const key = kind === "OWNED" ? "SAV_NOTE_UNBUYABLE_OWNED" : "SAV_NOTE_UNBUYABLE_REFUNDED";
      const done = await prisma.stockXStatusEvent.findUnique({ where: { orderMatchId_milestoneKey: { orderMatchId: c.matchId, milestoneKey: key } }, select: { id: true } });
      if (done) return false;
      const [{ findTicketByExternalId, addInternalNote }, { lateTicketRef }] = await Promise.all([import("@/lib/sav/gorgias"), import("@/lib/sav/gorgiasSync")]);
      const found = await findTicketByExternalId(lateTicketRef(c.orderName));
      if (!found.ok) throw new Error(found.error);
      const ticket = found.data;
      let posted = false;
      if (ticket && String(ticket.status).toLowerCase() !== "closed") {
        const r = await addInternalNote(ticket.id, text);
        if (!r.ok) throw new Error(r.error);
        posted = true;
      }
      await prisma.stockXStatusEvent.create({
        data: { orderMatchId: c.matchId, milestoneKey: key, milestoneTitle: posted ? `Note SAV ticket ${ticket!.id}` : "Pas de ticket Retard ouvert", statesHash: `unbuyable:${kind}`, emailedAt: new Date() },
      });
      return posted;
    },
    elsewhere: async (c, allowPaid) => {
      const { searchElsewhere, bestElsewhere } = await import("./elsewhere");
      const r = await searchElsewhere({ gtin: c.gtin ?? null, name: c.productName, size: c.sizeLabel, sku: c.sku ?? null }, allowPaid);
      if (!r) return { searched: false, paid: false, found: null };
      return { searched: true, paid: r.paid, found: bestElsewhere(r.offers, c.saleChf ?? null) };
    },
    alertFound: async (c, f) => {
      const { notifyNtfy } = await import("@/lib/notify/ntfy");
      const ship = f.shipChf != null ? ` + port ${Math.round(f.shipChf)}` : "";
      await notifyNtfy({
        title: `Trouvée dans une autre boutique : ${c.orderName}`,
        message: `${pairOf(c)}\n${f.seller} : ${Math.round(f.priceChf)} CHF${ship}, vendue ${c.saleChf != null ? Math.round(c.saleChf) : "?"} CHF, livre ${f.where === "CH" ? "en Suisse" : "en France"}.\nToucher pour ouvrir la boutique, puis noter l'achat dans « À acheter ».`,
        click: f.url,
        priority: "high",
        tags: ["mag"],
        dedupeKey: `elsewhere:${c.unitId}:${f.seller}`,
      });
    },
  };
}

const PAID_STATES = new Set(["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED"]);

export async function loadCandidates(): Promise<LoadedCandidate[]> {
  const { isTerminalStockxBuyStatus } = await import("@/lib/stockxBuyer/refundRelease");
  const units = await prisma.orderBookUnit.findMany({
    where: { channel: "SHOPIFY", state: "ORDERED", supplyCancelledAt: { not: null }, closedAt: null },
    select: { id: true, orderRef: true, lineRef: true, productName: true, sizeLabel: true, supplyCancelledAt: true, gtin: true, sku: true, orderedAt: true },
    orderBy: { supplyCancelledAt: "asc" },
    take: 200,
  });
  const since = new Date(Date.now() - BUY_IN_PROGRESS_MS);
  const out: LoadedCandidate[] = [];
  for (const u of units) {
    const names = orderNameVariants(u.orderRef);
    const [match, pairsOnLine, order, question, recentBuy, lastLook] = await Promise.all([
      prisma.orderMatch.findFirst({ where: { shopifyLineItemId: u.lineRef }, orderBy: { updatedAt: "desc" }, select: { id: true, stockxStatus: true, shopifyTotalPrice: true } }),
      prisma.orderBookUnit.count({ where: { channel: "SHOPIFY", lineRef: u.lineRef, closedAt: null } }),
      prisma.shopifyOrder.findFirst({ where: { orderName: { in: names } }, select: { cancelledAt: true, financialStatus: true } }),
      prisma.savRequest.count({ where: { orderName: { in: names }, lineId: numericId(u.lineRef), status: "OPEN" } }),
      prisma.buyerLineVerdict.count({
        where: { orderRef: { in: names }, decidedAt: { gte: since }, OR: [{ status: { in: ["bought", "retry"] } }, { reason: "rebuy_in_progress" }] },
      }),
      prisma.buyerLineVerdict.findFirst({ where: { orderRef: { in: names } }, orderBy: { decidedAt: "desc" }, select: { decidedAt: true } }),
    ]);
    const mail = match
      ? await prisma.stockXStatusEvent.findUnique({ where: { orderMatchId_milestoneKey: { orderMatchId: match.id, milestoneKey: "CUSTOMER_ORDER_CANCELED" } }, select: { emailedAt: true } })
      : null;
    out.push({
      candidate: {
        unitId: u.id,
        orderName: u.orderRef,
        lineRef: u.lineRef,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        supplyCancelledAt: u.supplyCancelledAt!,
        matchId: match?.id ?? null,
        gtin: u.gtin ?? null,
        sku: u.sku ?? null,
        saleChf: match?.shopifyTotalPrice != null ? Number(match.shopifyTotalPrice) || null : null,
      },
      facts: {
        channel: "SHOPIFY",
        unitState: "ORDERED",
        orderOpen: Boolean(order) && !order!.cancelledAt && PAID_STATES.has(String(order!.financialStatus ?? "").toUpperCase()),
        pairsOnLine,
        linked: Boolean(match) && !isTerminalStockxBuyStatus(String(match!.stockxStatus ?? "").toUpperCase()),
        buyInProgress: recentBuy > 0,
        questionOnPair: question > 0,
        cancelMailSentAt: mail?.emailedAt ?? null,
        canMail: Boolean(match),
        buyerLookedAt: lastLook?.decidedAt ?? null,
        since: PROCESS_STARTED_AT,
        orderedAt: u.orderedAt ?? null,
      },
    });
  }
  return out;
}

/** A pass with its line in the job log. */
export async function runUnbuyablePass(opts: { cfg?: UnbuyableConfig; deps?: PassDeps; now?: Date } = {}): Promise<PassReport> {
  const cfg = opts.cfg ?? configFromEnv();
  const startedAt = new Date();
  const report = await runPass(opts.deps ?? liveDeps(), cfg, opts.now ?? startedAt);
  if (cfg.mode !== "off") {
    await prisma.galaxusJobRun
      .create({
        data: { jobName: UNBUYABLE_JOB, startedAt, finishedAt: new Date(), success: report.errors.length === 0, errorMessage: report.errors[0]?.text?.slice(0, 500) ?? null, resultJson: report as unknown as object },
      })
      .catch(() => undefined);
  }
  return report;
}
