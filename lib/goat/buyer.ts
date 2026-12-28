/**
 * Buys on GOAT the customer pairs that were sold at a GOAT price (lib/orderbook/goatSale.ts). Every 10 minutes from 08:00
 * to 22:00 in Zurich (the bank may ask for a confirmation on the phone), inside the ops background worker.
 *
 *   npx tsx scripts/goat-buyer.ts on | off      a person's switch (.data/goat-buyer/goat.on), off by default
 *
 * The order of things makes a double purchase impossible: the claim is written, then the StockX buyer's attempts are
 * read (it does the reverse), then everything that says « already bought », then the page; « paying » is written before the
 * click. A payment without a clear answer is never tried again: the buyer stops and a person looks. docs/GOAT-BUYER.md.
 */
import type { SaleChannel } from "@/lib/profitability";
import type { NtfyMessage } from "@/lib/notify/ntfy";
import type { GoatCostModel } from "@/lib/stockxBuyer/goatWatch";
import { inAlertHours } from "@/lib/orderbook/goatOrderAlert";
import { goatSizeWords } from "@/lib/orderbook/goatSale";
import { AT_A_LOSS, draftCostChf, draftProblem, smallLossChf } from "./buyRules";
import type { GoatCheckout, PayResult } from "./checkout";
import { CARD_PAUSE_MS, cardPaused, cardRefused, dropClaim, goatHalt, haltGoat, isGoatBuyerOn, listClaims, oneAtATime, readClaim, REFUSED_MS, spentToday, STALE_MS, writeClaim, type Claim } from "./claims";
import { GoatSessionExpired } from "./read";

/** The only address the buyer accepts: the warehouse, as saved in our GOAT account. */
export const goatAddressId = (): number => Number(process.env.GOAT_ADDRESS_ID) || 103838673;

/** One pair to buy. */
export type GoatJob = { /** The StockX buyer's key for the same pair. */ key: string; unitId: string; orderRef: string; title: string; channel: SaleChannel; saleChf: number | null; goatId: number; slug: string; sizeUs: string; url: string; stuck?: boolean; /** GOAT's last known price, all in. */ knownChf?: number };
export type Outcome =
  | { kind: "bought"; goatOrder: string; chf: number }
  | { kind: "quote"; goatOrder: string; usd: number; chf: number; problem: string | null }
  | { kind: "refused" | "unknown" | "skipped"; reason: string };

export type BuyDeps = {
  /** Why this pair must not be bought now (StockX buyer on it, already bought…), null when free. `tell`: a person must know. */
  taken: (job: GoatJob) => Promise<{ why: string; tell?: boolean } | null>;
  checkout: <T>(want: { slug: string; sizeUs: string }, fn: (c: GoatCheckout) => Promise<T>) => Promise<T>;
  model: () => Promise<GoatCostModel>;
  /** Writes the purchase in the order book. */
  record: (job: GoatJob, goatOrder: string, chf: number) => Promise<void>;
  notify: (m: NtfyMessage) => Promise<unknown>;
};

const said = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);

/** One pair, from the claim to the order book. `quoteOnly`: up to the payment page, nothing paid, nothing kept. */
export async function buyOnGoat(job: GoatJob, deps: BuyDeps, opts: { quoteOnly?: boolean; maxChf?: number | null; now?: () => Date } = {}): Promise<Outcome> {
  const now = opts.now ?? (() => new Date());
  const before = readClaim(job.key);
  if (before === "broken" || (before && before.status !== "refused")) return { kind: "skipped", reason: before === "broken" ? "marque d'achat illisible" : `déjà pris par l'acheteur GOAT (${before.status})` };
  const claim: Claim = { key: job.key, unitId: job.unitId, orderRef: job.orderRef, title: job.title, at: now().getTime(), status: "busy" };
  writeClaim(claim);
  const free = () => (before ? writeClaim(before) : dropClaim(job.key));
  const ring = (title: string, message: string, tag: string, once?: Pick<NtfyMessage, "dedupeKey" | "dedupeTtlMs">) => deps.notify({ title: `${title} : ${job.orderRef}`, message, priority: "high", tags: [tag], click: job.url, ...once }).catch(() => null);
  const what = `${job.title} · ${goatSizeWords(job.sizeUs)}`;

  let paying: Claim | null = null;
  let result: { pay: PayResult; goatOrder: string; chf: number } | { quote: Outcome } | { no: string };
  try {
    const t = await deps.taken(job);
    if (t && !t.tell) {
      free();
      return { kind: "skipped", reason: t.why };
    }
    const model = await deps.model();
    if (t) result = { no: t.why };
    else result = await deps.checkout({ slug: job.slug, sizeUs: job.sizeUs }, async ({ draft, pay }) => {
      const chf = draftCostChf(draft, model);
      const problem = draftProblem(draft, job, { addressId: goatAddressId(), spentTodayChf: spentToday(listClaims(), now()), model, maxChf: opts.maxChf });
      if (opts.quoteOnly) return { quote: { kind: "quote", goatOrder: draft.number, usd: draft.totalCents / 100, chf, problem } };
      if (problem) return { no: problem };
      // The page took a minute: the StockX buyer, a person or a mail may have spoken since.
      const late = await deps.taken(job);
      if (late) return { no: late.why };
      paying = { ...claim, at: now().getTime(), status: "paying", goatOrder: draft.number, chf };
      writeClaim(paying);
      return { pay: await pay(() => void ring("Achat GOAT à confirmer", `${what}, ${Math.round(draft.totalCents / 100)} USD. La banque demande une confirmation : ouvrir l'application de la carte dans les 5 minutes.`, "bank")), goatOrder: draft.number, chf };
    });
  } catch (err) {
    const c = paying as Claim | null;
    result = c ? { pay: { kind: "unknown", reason: said(err) }, goatOrder: c.goatOrder!, chf: c.chf! } : { no: said(err) };
    if (!c && err instanceof GoatSessionExpired) {
      free();
      await ring("Session GOAT expirée", said(err), "warning");
      return { kind: "skipped", reason: said(err) };
    }
  }

  if ("quote" in result) {
    free();
    return result.quote;
  }
  const no = "no" in result ? result.no : result.pay.kind === "refused" ? result.pay.reason : null;
  if (no) {
    // Nothing paid: StockX may have the pair again; a person is told once, with the page to buy it. A pair GOAT sells at a
    // loss is not worth a ring: « À acheter » shows its price.
    writeClaim({ ...claim, at: now().getTime(), status: "refused", reason: no });
    if (cardRefused(no)) await ring("Carte GOAT refusée", `${what}\n${no}\nRien n'a été payé. L'acheteur GOAT réessaie toutes les 3 h ; il faut approvisionner la carte enregistrée sur GOAT.`, "credit_card", { dedupeKey: "goat-card", dedupeTtlMs: 12 * 3_600_000 });
    else if (!no.startsWith(AT_A_LOSS)) await ring("À acheter à la main sur GOAT", `${what}\nPas acheté : ${no}.\nPuis noter l'achat dans « À acheter ».`, "goat", { dedupeKey: `goat-buyer-no:${job.key}`, dedupeTtlMs: 7 * 86_400_000 });
    return { kind: "refused", reason: no };
  }
  const { pay, goatOrder, chf } = result as { pay: PayResult; goatOrder: string; chf: number };
  if (pay.kind === "unknown") {
    writeClaim({ ...claim, at: now().getTime(), status: "unknown", goatOrder, chf, reason: pay.reason });
    haltGoat(`${job.orderRef} : ${pay.reason}`);
    await ring("Achat GOAT à vérifier", `${what}\nPaiement parti sans réponse claire (${pay.reason}). Regarder la commande ${goatOrder} sur goat.com. L'acheteur GOAT est arrêté, StockX ne la rachètera pas.`, "warning");
    return { kind: "unknown", reason: pay.reason };
  }
  writeClaim({ ...claim, at: now().getTime(), status: "paid", goatOrder, chf });
  const noted = await deps.record(job, goatOrder, chf).then(() => true, (err) => (console.error("[goat-buyer] not written in the book", said(err)), false));
  await ring("Acheté sur GOAT", `${what}\nCommande ${goatOrder}, environ ${Math.round(chf)} CHF tout compris, vendue ${Math.round(job.saleChf ?? 0)} CHF.${noted ? "" : "\nÀ noter à la main dans « À acheter »."}`, "goat");
  return { kind: "bought", goatOrder, chf };
}

/** After a crash: a page left open is forgotten, a payment left half-way stops the buyer and calls a person. */
export async function settleCrashed(notify: BuyDeps["notify"], now: Date = new Date()): Promise<void> {
  for (const c of listClaims()) {
    if (now.getTime() - c.at < STALE_MS) continue;
    if (c.status === "busy") dropClaim(c.key);
    if (c.status !== "paying") continue;
    writeClaim({ ...c, status: "unknown", reason: "arrêt pendant le paiement" });
    haltGoat(`${c.orderRef} : arrêt pendant le paiement`);
    await notify({ title: `Achat GOAT à vérifier : ${c.orderRef}`, message: `${c.title}\nLe serveur s'est arrêté pendant le paiement. Regarder la commande ${c.goatOrder} sur goat.com. L'acheteur GOAT est arrêté.`, priority: "high", tags: ["warning"] }).catch(() => null);
  }
}

/**
 * Pure: the pairs of this pass, oldest order first; a refused one waits REFUSED_MS (a refused card: CARD_PAUSE_MS). Any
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
      return !c || (c.status === "refused" && now.getTime() - c.at >= (cardRefused(c.reason) ? CARD_PAUSE_MS : REFUSED_MS));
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
      await settleCrashed(deps.notify);
      if (isGoatBuyerOn() && !goatHalt() && inAlertHours(new Date())) {
        for (const job of dueJobs(await findGoatJobs(), listClaims(), new Date()).slice(0, PER_PASS)) {
          if (!isGoatBuyerOn() || goatHalt() || cardPaused(listClaims(), new Date())) break;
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
