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
import { AT_A_LOSS, draftCostChf, draftProblem, smallLossChf } from "./buyRules";
import type { GoatCheckout } from "./checkout";
import { dropClaim, isGoatBuyerOn, LINK_MS, listClaims, oneAtATime, readClaim, REFUSED_MS, spentToday, STALE_MS, writeClaim, type Claim } from "./claims";
import { GoatSessionExpired } from "./read";

/** The only address the buyer accepts: the warehouse, as saved in our GOAT account. */
export const goatAddressId = (): number => Number(process.env.GOAT_ADDRESS_ID) || 103838673;

/** One pair to buy. */
export type GoatJob = { /** The StockX buyer's key for the same pair. */ key: string; unitId: string; orderRef: string; title: string; channel: SaleChannel; saleChf: number | null; goatId: number; slug: string; sizeUs: string; url: string; stuck?: boolean; /** GOAT's last known price, all in. */ knownChf?: number };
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
  /** Reads the product again at GOAT and corrects what we sell: the pair just taken may have been the last at that price. */
  reread: (goatId: number) => Promise<unknown>;
};

/** GOAT's order costs this much more than the price we sell at: our price is out of date. */
const MOVED = 1.05;
const said = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);

/** Our own prices only: a failure never stops a purchase, the daily read comes later. */
const reread = (deps: Pick<BuyDeps, "reread">, goatId: number) => deps.reread(goatId).catch((err) => console.error("[goat-buyer] prices not read again", goatId, said(err)));

/** One pair, from the claim to PayPal's link on the phone. `quoteOnly`: up to the payment page, nothing paid, nothing kept. */
export async function buyOnGoat(job: GoatJob, deps: BuyDeps, opts: { quoteOnly?: boolean; maxChf?: number | null; now?: () => Date } = {}): Promise<Outcome> {
  const now = opts.now ?? (() => new Date());
  const before = readClaim(job.key);
  if (before === "broken" || (before && before.status !== "refused")) return { kind: "skipped", reason: before === "broken" ? "marque d'achat illisible" : `déjà pris par l'acheteur GOAT (${before.status})` };
  const claim: Claim = { key: job.key, unitId: job.unitId, orderRef: job.orderRef, title: job.title, goatId: job.goatId, at: now().getTime(), status: "busy" };
  writeClaim(claim);
  const free = () => (before ? writeClaim(before) : dropClaim(job.key));
  const ring = (title: string, message: string, tag: string, more?: Pick<NtfyMessage, "dedupeKey" | "dedupeTtlMs" | "click">) => deps.notify({ title: `${title} : ${job.orderRef}`, message, priority: "high", tags: [tag], click: job.url, ...more }).catch(() => null);
  const what = `${job.title} · ${goatSizeWords(job.sizeUs)}`;

  let result: { link: string; draft: { number: string; totalCents: number }; chf: number } | { quote: Outcome } | { no: string };
  try {
    const t = await deps.taken(job);
    if (t && !t.tell) {
      free();
      return { kind: "skipped", reason: t.why };
    }
    const model = await deps.model();
    if (t) result = { no: t.why };
    else result = await deps.checkout({ slug: job.slug, sizeUs: job.sizeUs }, async ({ draft, ask }) => {
      const chf = draftCostChf(draft, model);
      const problem = draftProblem(draft, job, { addressId: goatAddressId(), spentTodayChf: spentToday(listClaims(), now()), model, maxChf: opts.maxChf });
      if (job.knownChf && chf > job.knownChf * MOVED) await reread(deps, job.goatId);
      if (opts.quoteOnly) return { quote: { kind: "quote", goatOrder: draft.number, usd: draft.totalCents / 100, chf, problem } };
      if (problem) return { no: problem };
      // Two customers, same model and size: GOAT may hand back the order already prepared for the first one.
      const twin = listClaims().find((c) => c.key !== job.key && c.goatOrder === draft.number && c.status !== "refused");
      if (twin) return { no: `GOAT redonne la commande déjà préparée pour ${twin.orderRef}` };
      // The page took a minute: the StockX buyer, a person or a mail may have spoken since.
      const late = await deps.taken(job);
      if (late) return { no: late.why };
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
    // Nothing paid: StockX may have the pair again; a person is told once, with the page to buy it. A pair GOAT sells at a
    // loss is not worth a ring: « À acheter » shows its price.
    writeClaim({ ...claim, at: now().getTime(), status: "refused", reason: result.no });
    if (!result.no.startsWith(AT_A_LOSS)) await ring("À acheter à la main sur GOAT", `${what}\nPas acheté : ${result.no}.\nPuis noter l'achat dans « À acheter ».`, "goat", { dedupeKey: `goat-buyer-no:${job.key}`, dedupeTtlMs: 7 * 86_400_000 });
    return { kind: "refused", reason: result.no };
  }
  const { link, draft, chf } = result;
  const usd = draft.totalCents / 100;
  // Written before the phone rings: from here a person may pay at any moment.
  writeClaim({ ...claim, at: now().getTime(), status: "waiting", goatOrder: draft.number, chf, payUrl: link });
  await ring("À valider sur PayPal", `${what}\n${Math.round(usd)} USD, environ ${Math.round(chf)} CHF tout compris, vendue ${Math.round(job.saleChf ?? 0)} CHF.\nToucher pour ouvrir PayPal et valider. Lien valable 3 h.`, "goat", { click: link });
  return { kind: "link", goatOrder: draft.number, usd, chf, url: link };
}

/**
 * What became of the links: an order GOAT shows in its history is paid and goes to the order book; a dead link frees the
 * pair. A history that cannot be read changes nothing. A page left open by a crash is forgotten.
 */
export async function settleWaiting(deps: Pick<BuyDeps, "history" | "record" | "notify" | "reread">, now: Date = new Date()): Promise<Array<{ orderRef: string; now: string }>> {
  const claims = listClaims();
  for (const c of claims) if (c.status === "busy" && now.getTime() - c.at >= STALE_MS) dropClaim(c.key);
  const waiting = claims.filter((c) => c.status === "waiting" && c.goatOrder);
  if (!waiting.length) return [];
  const history = await deps.history();
  const out: Array<{ orderRef: string; now: string }> = [];
  const ring = (c: Claim, title: string, message: string, tag: string) => deps.notify({ title: `${title} : ${c.orderRef}`, message: `${c.title}\n${message}`, priority: "default", tags: [tag] }).catch(() => null);
  for (const c of waiting) {
    const { payUrl: _dead, ...kept } = c;
    if (!history.has(c.goatOrder!)) {
      if (now.getTime() - c.at < LINK_MS) continue;
      writeClaim({ ...kept, at: now.getTime(), status: "refused", reason: "pas validé sur PayPal à temps" });
      out.push({ orderRef: c.orderRef, now: "refused" });
    } else if (history.get(c.goatOrder!) === "CANCELLED") {
      writeClaim({ ...kept, at: now.getTime(), status: "refused", reason: "annulé par GOAT" });
      await ring(c, "GOAT a annulé un achat", `Commande ${c.goatOrder}. Les acheteurs cherchent un autre vendeur.`, "warning");
      out.push({ orderRef: c.orderRef, now: "refused" });
    } else {
      writeClaim({ ...kept, at: now.getTime(), status: "paid" });
      const noted = await deps.record(c, c.goatOrder!, c.chf ?? 0).then(() => true, (err) => (console.error("[goat-buyer] not written in the book", said(err)), false));
      await ring(c, "Acheté sur GOAT", `Commande ${c.goatOrder}, environ ${Math.round(c.chf ?? 0)} CHF tout compris.${noted ? "" : "\nÀ noter à la main dans « À acheter »."}`, "goat");
      if (c.goatId) await reread(deps, c.goatId);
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
      return !c || (c.status === "refused" && now.getTime() - c.at >= REFUSED_MS);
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
