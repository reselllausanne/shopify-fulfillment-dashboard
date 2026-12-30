/**
 * Buys on GOAT the customer pairs that were sold at a GOAT price (lib/orderbook/goatSale.ts). Every 10 minutes from 08:00
 * to 22:00 in Zurich, inside the ops background worker. It prepares and checks everything, then sends PayPal's link to the
 * phone; a person confirms there, and the GOAT history says when it is paid.
 *
 *   npx tsx scripts/goat-buyer.ts on | off      a person's switch (.data/goat-buyer/goat.on), off by default
 *
 * The order of things makes a double purchase impossible: the claim is written, then the StockX buyer's attempts are
 * read (it does the reverse), then everything that says « already bought », then the page. The pair stays claimed as long
 * as the link can still be confirmed. docs/GOAT-BUYER.md.
 */
import type { SaleChannel } from "@/lib/profitability";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import type { GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { inAlertHours } from "@/lib/orderbook/goatOrderAlert";
import { goatSizeWords } from "@/lib/orderbook/goatSale";
import { draftCostChf, draftProblem, smallLossChf } from "./buyRules";
import type { GoatCheckout } from "./checkout";
import { dropClaim, isGoatBuyerOn, LINK_MS, LINK_OPEN_MS, listClaims, NOT_CONFIRMED, oneAtATime, readClaim, REFUSED_MS, REMIND_MS, spentToday, STALE_MS, writeClaim, type Claim } from "./claims";
import { GoatSessionExpired } from "./read";

/** The only address the buyer accepts: the warehouse, as saved in our GOAT account. */
export const goatAddressId = (): number => Number(process.env.GOAT_ADDRESS_ID) || 103838673;

/** One pair to buy. */
export type GoatJob = { /** The StockX buyer's key for the same pair. */ key: string; unitId: string; orderRef: string; title: string; channel: SaleChannel; saleChf: number | null; goatId: number; slug: string; sizeUs: string; /** Our own style code and size, for the person who confirms. */ style?: string | null; sizeEu?: string | null; url: string; stuck?: boolean; /** GOAT's last known price, all in. */ knownChf?: number };
export type Outcome =
  | { kind: "link"; goatOrder: string; usd: number; chf: number; url: string }
  | { kind: "quote"; goatOrder: string; usd: number; chf: number; problem: string | null }
  | { kind: "refused" | "skipped"; reason: string };

export type BuyDeps = {
  /** Why this pair must not be bought now (StockX buyer on it, already bought…), null when free. `tell`: a person must know. */
  taken: (job: GoatJob) => Promise<{ why: string; tell?: boolean } | null>;
  checkout: <T>(want: { slug: string; sizeUs: string }, fn: (c: GoatCheckout) => Promise<T>) => Promise<T>;
  model: () => Promise<GoatCostModel>;
  /** GOAT's purchase history: order number → « CANCELLED », another word, or null while it is being prepared. An order not paid is not in it. */
  history: () => Promise<Map<string, string | null>>;
  /** Writes the purchase in the order book. */
  record: (job: Pick<GoatJob, "key" | "unitId" | "orderRef">, goatOrder: string, chf: number) => Promise<void>;
  notify: (m: NtfyMessage) => Promise<unknown>;
};

const said = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);

/** One pair, from the claim to PayPal's link on the phone. `quoteOnly`: up to the payment page, nothing paid, nothing kept. */
export async function buyOnGoat(job: GoatJob, deps: BuyDeps, opts: { quoteOnly?: boolean; maxChf?: number | null; now?: () => Date } = {}): Promise<Outcome> {
  const now = opts.now ?? (() => new Date());
  const before = readClaim(job.key);
  if (before === "broken" || (before && before.status !== "refused")) return { kind: "skipped", reason: before === "broken" ? "marque d'achat illisible" : `déjà pris par l'acheteur GOAT (${before.status})` };
  const claim: Claim = { key: job.key, unitId: job.unitId, orderRef: job.orderRef, title: job.title, at: now().getTime(), status: "busy" };
  writeClaim(claim);
  const free = () => (before ? writeClaim(before) : dropClaim(job.key));
  const ring = (title: string, message: string, tag: string, more?: Pick<NtfyMessage, "dedupeKey" | "dedupeTtlMs" | "click">) => deps.notify({ title: `${title} : ${job.orderRef}`, message, priority: "high", tags: [tag], click: job.url, ...more }).catch(() => null);
  const what = [job.title, job.style ?? "", job.sizeEu ? `${job.sizeEu} (${goatSizeWords(job.sizeUs)})` : goatSizeWords(job.sizeUs)].filter(Boolean).join(" · ");

  let result: { link: string; draft: { number: string; totalCents: number }; chf: number } | { quote: Outcome } | { no: string; tell?: boolean };
  try {
    const t = await deps.taken(job);
    if (t && !t.tell) {
      free();
      return { kind: "skipped", reason: t.why };
    }
    const model = await deps.model();
    if (t) result = { no: t.why, tell: true };
    else result = await deps.checkout({ slug: job.slug, sizeUs: job.sizeUs }, async ({ draft, ask }) => {
      const chf = draftCostChf(draft, model);
      const problem = draftProblem(draft, job, { addressId: goatAddressId(), spentTodayChf: spentToday(listClaims(), now()), model, maxChf: opts.maxChf });
      if (opts.quoteOnly) return { quote: { kind: "quote", goatOrder: draft.number, usd: draft.totalCents / 100, chf, problem } };
      if (problem) return { no: problem };
      // Two customers, same model and size: GOAT may hand back the order already prepared for the first one.
      const twin = listClaims().find((c) => c.key !== job.key && c.goatOrder === draft.number && c.status !== "refused");
      if (twin) return { no: `GOAT redonne la commande déjà préparée pour ${twin.orderRef}` };
      // The page took a minute: the StockX buyer, a person or a mail may have spoken since.
      const late = await deps.taken(job);
      if (late) return { no: late.why, tell: late.tell };
      const a = await ask();
      return a.kind === "link" ? { link: a.url, draft, chf } : { no: a.reason };
    });
  } catch (err) {
    // Nobody has the link yet: nothing can be paid.
    if (err instanceof GoatSessionExpired) {
      free();
      await ring("Session GOAT expirée", said(err), "warning");
      return { kind: "skipped", reason: said(err) };
    }
    result = { no: said(err) };
  }

  if ("quote" in result) {
    free();
    return result.quote;
  }
  if ("no" in result) {
    // Nothing paid: StockX may have the pair again. The phone rings only when a person has something to check (a purchase
    // that may already exist); a loss, a sold-out size or a page that failed is said by the morning list, which comes back
    // every day (lib/stockxBuyer/troubleWatch.ts).
    writeClaim({ ...claim, at: now().getTime(), status: "refused", reason: result.no });
    if (result.tell) await ring("Peut-être déjà achetée", `${what}\nL'acheteur GOAT s'est arrêté : ${result.no}.\nVérifier, puis relier cet achat dans « À acheter ».`, "goat", { dedupeKey: `goat-buyer-no:${job.key}`, dedupeTtlMs: 2 * 86_400_000 });
    return { kind: "refused", reason: result.no };
  }
  const { link, draft, chf } = result;
  const usd = draft.totalCents / 100;
  // Written before the phone rings: from here a person may pay at any moment.
  writeClaim({ ...claim, at: now().getTime(), status: "waiting", goatOrder: draft.number, chf, payUrl: link });
  await ring("À valider sur PayPal", `${what}\n${Math.round(usd)} USD, environ ${Math.round(chf)} CHF tout compris, vendue ${Math.round(job.saleChf ?? 0)} CHF.\nToucher pour payer. Lien valable 3 h ; sans réponse, un nouveau arrive plus tard.`, "goat", { click: link });
  return { kind: "link", goatOrder: draft.number, usd, chf, url: link };
}

/**
 * What became of the links: an order GOAT shows in its history is paid and goes to the order book; a dead link frees the
 * pair. A history that cannot be read changes nothing. A page left open by a crash is forgotten.
 */
export async function settleWaiting(deps: Pick<BuyDeps, "history" | "record" | "notify">, now: Date = new Date()): Promise<Array<{ orderRef: string; now: string }>> {
  const claims = listClaims();
  for (const c of claims) if (c.status === "busy" && now.getTime() - c.at >= STALE_MS) dropClaim(c.key);
  const waiting = claims.filter((c) => c.status === "waiting" && c.goatOrder);
  if (!waiting.length) return [];
  const history = await deps.history();
  const out: Array<{ orderRef: string; now: string }> = [];
  const ring = (c: Claim, title: string, message: string, tag: string) => deps.notify({ title: `${title} : ${c.orderRef}`, message: `${c.title}\n${message}`, priority: "default", tags: [tag] }).catch(() => null);
  for (const c of waiting) {
    const { payUrl: _dead, reminded: _told, ...kept } = c;
    if (!history.has(c.goatOrder!)) {
      const age = now.getTime() - c.at;
      if (age >= REMIND_MS && age < LINK_OPEN_MS && c.payUrl && !c.reminded && inAlertHours(now)) {
        writeClaim({ ...c, reminded: true });
        await deps.notify({ title: `Rappel, expire dans 1 h : ${c.orderRef}`, message: `${c.title}\nEnviron ${Math.round(c.chf ?? 0)} CHF à payer sur PayPal.`, priority: "high", tags: ["goat"], click: c.payUrl }).catch(() => null);
      }
      if (age < LINK_MS) continue;
      writeClaim({ ...kept, at: now.getTime(), status: "refused", reason: NOT_CONFIRMED });
      out.push({ orderRef: c.orderRef, now: "refused" });
    } else if (history.get(c.goatOrder!) === "CANCELLED") {
      writeClaim({ ...kept, at: now.getTime(), status: "refused", reason: "annulé par GOAT" });
      await ring(c, "GOAT a annulé un achat", `Commande ${c.goatOrder}. Les acheteurs cherchent un autre vendeur.`, "warning");
      out.push({ orderRef: c.orderRef, now: "refused" });
    } else {
      writeClaim({ ...kept, at: now.getTime(), status: "paid" });
      const noted = await deps.record(c, c.goatOrder!, c.chf ?? 0).then(() => true, (err) => (console.error("[goat-buyer] not written in the book", said(err)), false));
      await ring(c, "Acheté sur GOAT", `Commande ${c.goatOrder}, environ ${Math.round(c.chf ?? 0)} CHF tout compris.${noted ? "" : "\nÀ noter à la main dans « À acheter »."}`, "goat");
      out.push({ orderRef: c.orderRef, now: "paid" });
    }
  }
  return out;
}

/**
 * Pure: the pairs of this pass, oldest order first; a refused one waits REFUSED_MS. Any
 * age, as long as the channel keeps the order open: on 2026-12-28 one had waited since 24.11, refused 84 times by the
 * StockX buyer at 408 CHF, while GOAT had it for 184. A shop order is read on the shop just before (buyerDeps.ts `taken`).
 */
export function dueJobs(jobs: Array<GoatJob & { orderedAt: Date | string }>, claims: Claim[], now: Date): GoatJob[] {
  const by = new Map(claims.map((c) => [c.key, c]));
  return jobs
    // Known far above the sale: the page is not even opened (its price is read again every day, pckt/goatPrices.ts).
    .filter((j) => !(j.knownChf && j.saleChf && j.knownChf * 0.95 > j.saleChf + (j.stuck ? smallLossChf(j.saleChf) : 0)))
    .filter((j) => {
      const c = by.get(j.key);
      return !c || (c.status === "refused" && (c.reason === NOT_CONFIRMED || now.getTime() - c.at >= REFUSED_MS));
    })
    .sort((a, b) => new Date(a.orderedAt).getTime() - new Date(b.orderedAt).getTime());
}

export const TICK_MS = 10 * 60_000;
const PER_PASS = 3;

export function startGoatBuyerLoop(): void {
  const tick = async () => {
    try {
      const { liveBuyDeps, findGoatJobs } = await import("./buyerDeps");
      const deps = liveBuyDeps();
      // Links already sent are followed at any hour, even when the buyer is off.
      const settled = await oneAtATime(() => settleWaiting(deps));
      if (settled?.length) console.info("[goat-buyer] links", settled);
      if (isGoatBuyerOn() && inAlertHours(new Date())) {
        for (const job of dueJobs(await findGoatJobs(), listClaims(), new Date()).slice(0, PER_PASS)) {
          if (!isGoatBuyerOn()) break;
          const r = await oneAtATime(() => buyOnGoat(job, deps));
          console.info("[goat-buyer]", job.orderRef, r?.kind ?? "another purchase is running", r && "reason" in r ? r.reason : "");
        }
      }
    } catch (err) {
      console.error("[goat-buyer] pass failed", said(err));
    } finally {
      setTimeout(() => void tick(), TICK_MS).unref?.();
    }
  };
  console.info(`[goat-buyer] loop start (${isGoatBuyerOn() ? "on" : "off"})`);
  setTimeout(() => void tick(), 4 * 60_000).unref?.();
}
