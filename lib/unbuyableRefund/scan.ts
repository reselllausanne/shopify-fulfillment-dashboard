import { prisma } from "@/app/lib/prisma";
import { ddmm } from "@/lib/alerts/time";
import { configFromEnv, decideUnbuyable, type UnbuyableConfig, type UnbuyableDecision, type UnbuyableFacts } from "./decide";

/**
 * One pass of the "unbuyable pair" refund: every Shopify pair whose StockX buy was cancelled and that the buyer
 * cannot buy again is looked at; the ones the rule is sure about are refunded (line cancelled in Shopify, journal
 * in SavAction) and the customer gets one mail. UNBUYABLE_REFUND=dry only reports; live acts.
 */

export const UNBUYABLE_JOB = "unbuyable-refund";

export type Candidate = {
  unitId: string;
  orderName: string;
  lineRef: string;
  productName: string;
  sizeLabel: string | null;
  supplierRef: string | null;
  supplyCancelledAt: Date;
  matchId: string | null;
};

export type LoadedCandidate = { candidate: Candidate; facts: Omit<UnbuyableFacts, "now"> };

export type RefundOutcome = { amount: number; currency: string; mode: string; repeated: boolean };

export type PassDeps = {
  load: () => Promise<LoadedCandidate[]>;
  refund: (c: Candidate, note: string) => Promise<RefundOutcome>;
  mail: (c: Candidate, refund: { amount: number; currency: string; orderContinues: boolean }) => Promise<{ sent: boolean; reason?: string }>;
};

export type PassLine = { order: string; pair: string; text: string };

export type PassReport = {
  mode: UnbuyableConfig["mode"];
  at: string;
  considered: number;
  refunded: PassLine[];
  wouldRefund: PassLine[];
  waiting: PassLine[];
  people: PassLine[];
  skipped: number;
  errors: PassLine[];
};

const pairOf = (c: Candidate) => `${c.productName}${c.sizeLabel ? ` (${c.sizeLabel})` : ""}`;
const line = (c: Candidate, text: string): PassLine => ({ order: c.orderName, pair: pairOf(c), text });

export const orderNameVariants = (name: string): string[] => {
  const bare = name.replace(/^#/, "");
  return [name, bare, `#${bare}`].filter((v, i, a) => a.indexOf(v) === i);
};
const numericId = (gid: string) => String(gid).replace(/^gid:\/\/shopify\/\w+\//, "");

/** Pure: the passes' work on already-loaded facts. Oldest cancellation first; at most cfg.maxPerPass refunds. */
export async function runPass(deps: PassDeps, cfg: UnbuyableConfig, now: Date = new Date()): Promise<PassReport> {
  const report: PassReport = { mode: cfg.mode, at: now.toISOString(), considered: 0, refunded: [], wouldRefund: [], waiting: [], people: [], skipped: 0, errors: [] };
  if (cfg.mode === "off") return report;
  const loaded = (await deps.load()).sort((a, b) => a.candidate.supplyCancelledAt.getTime() - b.candidate.supplyCancelledAt.getTime());
  report.considered = loaded.length;
  let refunds = 0;
  for (const { candidate: c, facts } of loaded) {
    const d: UnbuyableDecision = decideUnbuyable({ ...facts, now }, cfg);
    if (d.act === "SKIP") report.skipped += 1;
    else if (d.act === "PERSON") report.people.push(line(c, d.reason));
    else if (d.act === "WAIT") report.waiting.push(line(c, d.dueAt ? `${d.reason} (jusqu'au ${ddmm(d.dueAt)})` : d.reason));
    else if (cfg.mode === "dry") report.wouldRefund.push(line(c, `à rembourser (annulée le ${ddmm(c.supplyCancelledAt)})`));
    else if (refunds >= cfg.maxPerPass) report.waiting.push(line(c, "à rembourser, au prochain passage (plafond par passage atteint)"));
    else {
      refunds += 1;
      try {
        const r = await deps.refund(c, `Remboursement automatique : plus aucun vendeur pour cette paire (achat annulé le ${ddmm(c.supplyCancelledAt)}).`);
        let mailText = "";
        try {
          const m = await deps.mail(c, { amount: r.amount, currency: r.currency, orderContinues: r.mode === "CANCEL_LINE" });
          mailText = m.sent ? ", client prévenu par mail" : `, mail non envoyé (${m.reason ?? "?"})`;
        } catch (err) {
          mailText = `, mail en échec (${err instanceof Error ? err.message : String(err)})`;
        }
        report.refunded.push(line(c, `${r.amount.toFixed(2)} ${r.currency} remboursés${r.repeated ? " (déjà fait avant)" : ""}${mailText}`));
      } catch (err) {
        // A refusal of the shop or of the SAV rules is for a person; the order is never retried blindly.
        report.errors.push(line(c, err instanceof Error ? err.message : String(err)));
      }
    }
  }
  return report;
}

/** The real dependencies: the order book, the SAV actions, the delay-mail system. */
export function liveDeps(): PassDeps {
  return {
    load: loadCandidates,
    refund: async (c, note) => {
      const { savActions } = await import("@/lib/sav/actionsLive");
      const r = await savActions.execute({ orderName: c.orderName, kind: "CANCEL", lineId: numericId(c.lineRef), opKey: `unbuyable-${c.unitId}`, notifyCustomer: false, note }, "admin");
      return { amount: Number(r.action.amount ?? 0), currency: r.action.currency ?? "CHF", mode: String(r.action.mode ?? ""), repeated: r.repeated };
    },
    mail: async (c, refund) => {
      if (!c.matchId) return { sent: false, reason: "pas de ligne StockX liée" };
      const { sendCustomerDelayMail } = await import("@/lib/stockxDelayRebuy/sendCustomer");
      const r = await sendCustomerDelayMail({ orderMatchId: c.matchId, kind: "CANCEL_REFUNDED", refund });
      return { sent: Boolean(r.sent), reason: r.skipped ? r.reason : r.error };
    },
  };
}

const PAID_STATES = new Set(["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED"]);

export async function loadCandidates(): Promise<LoadedCandidate[]> {
  const units = await prisma.orderBookUnit.findMany({
    where: { channel: "SHOPIFY", state: "ORDERED", supplyCancelledAt: { not: null }, closedAt: null },
    select: { id: true, orderRef: true, lineRef: true, productName: true, sizeLabel: true, supplierRef: true, supplyCancelledAt: true },
    orderBy: { supplyCancelledAt: "asc" },
    take: 200,
  });
  const out: LoadedCandidate[] = [];
  for (const u of units) {
    const names = orderNameVariants(u.orderRef);
    const [match, pairsOnLine, order, requests, tasks, handled] = await Promise.all([
      prisma.orderMatch.findFirst({ where: { shopifyLineItemId: u.lineRef, ...(u.supplierRef ? { stockxOrderNumber: u.supplierRef } : {}) }, select: { id: true } }),
      prisma.orderBookUnit.count({ where: { channel: "SHOPIFY", lineRef: u.lineRef, closedAt: null } }),
      prisma.shopifyOrder.findFirst({ where: { orderName: { in: names } }, select: { cancelledAt: true, financialStatus: true } }),
      prisma.savRequest.count({ where: { orderName: { in: names }, status: "OPEN" } }),
      prisma.savTask.count({ where: { orderName: { in: names }, status: "OPEN" } }),
      prisma.savTask.findFirst({ where: { orderName: { in: names }, kind: "LATE_HANDLED" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    ]);
    const [verdict, mail] = await Promise.all([
      u.supplierRef
        ? prisma.buyerLineVerdict.findFirst({ where: { stockxOrderNumber: u.supplierRef, source: "rebuy_sweep" }, orderBy: { decidedAt: "desc" }, select: { status: true, reason: true, decidedAt: true } })
        : Promise.resolve(null),
      match ? prisma.stockXStatusEvent.findUnique({ where: { orderMatchId_milestoneKey: { orderMatchId: match.id, milestoneKey: "CUSTOMER_ORDER_CANCELED" } }, select: { emailedAt: true } }) : Promise.resolve(null),
    ]);
    out.push({
      candidate: { unitId: u.id, orderName: u.orderRef, lineRef: u.lineRef, productName: u.productName, sizeLabel: u.sizeLabel, supplierRef: u.supplierRef, supplyCancelledAt: u.supplyCancelledAt!, matchId: match?.id ?? null },
      facts: {
        channel: "SHOPIFY",
        unitState: "ORDERED",
        pairsOnLine,
        orderOpen: Boolean(order) && !order!.cancelledAt && PAID_STATES.has(String(order!.financialStatus ?? "").toUpperCase()),
        personOnIt: requests + tasks > 0,
        handledAt: handled?.createdAt ?? null,
        verdict,
        cancelMailSentAt: mail?.emailedAt ?? null,
      },
    });
  }
  return out;
}

/** A pass with its line in the job log (what the dry run on the server and the SAV screen read). */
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
