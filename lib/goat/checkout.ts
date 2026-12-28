/**
 * One pair on goat.com, from its page to the payment, in our own account: size → « Buy New » → « Select » → the order GOAT
 * prepares. Whoever calls reads that order and decides; only `pay` clicks. Every request that writes to GOAT is stopped
 * unless buyRules.ts lets it through, and the payment has a door of its own (payGate). A robot check is never worked
 * around: the click then sends nothing, which is a clear « not paid », and a person buys the pair.
 */
import type { Page } from "playwright";
import { isPayPath, mayWrite, payGate, readDraft, readPayAnswer, type GoatDraft, type PayAnswer, type PayGate } from "./buyRules";
import { GoatSessionExpired, openGoatBrowser } from "./read";

export type PayResult = Exclude<PayAnswer, { kind: "bank" }>;
export type GoatCheckout = { draft: GoatDraft; /** Clicks once. `onBank`: the bank wants a confirmation on the phone. */ pay: (onBank: () => void) => Promise<PayResult> };

/** GOAT could not be brought to the payment page: nothing was sent. */
export class GoatPageProblem extends Error {}

const ANSWER_MS = 60_000;
const BANK_MS = 5 * 60_000;
const onGoat = (u: URL) => /(^|\.)goat\.com$/.test(u.hostname);

/** The door is shut (null) until the caller pays. */
export async function guard(page: Page, door: { gate: PayGate | null }): Promise<void> {
  await page.route("**/*", (route) => {
    const q = route.request();
    if (["media", "font", "image"].includes(q.resourceType())) return route.abort();
    const u = new URL(q.url());
    if (q.method() === "GET" || q.method() === "HEAD" || !onGoat(u) || /^\/cdn-cgi\//.test(u.pathname)) return route.continue();
    const ok = isPayPath(u.pathname) ? Boolean(door.gate?.allow(q.method(), u.pathname, q.postData())) : mayWrite(q.method(), u.pathname, q.postData());
    return ok ? route.continue() : route.abort();
  });
}

/** From the product page to the order GOAT prepared. */
export async function toDraft(page: Page, slug: string, sizeUs: string): Promise<GoatDraft> {
  await page.goto(`https://www.goat.com/sneakers/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const size = page.locator(`[data-qa="buy_bar_size_${sizeUs}"]`).first();
  await size.waitFor({ state: "attached", timeout: 25_000 }).catch(() => {
    throw new GoatPageProblem("la taille n'apparaît pas sur la page GOAT");
  });
  await page.waitForTimeout(3_000);
  await page.locator("#onetrust-reject-all-handler, #onetrust-accept-btn-handler").first().click({ timeout: 1_500 }).catch(() => null);
  const step = async (what: string, act: Promise<unknown>) => {
    await act.catch(() => {
      throw new GoatPageProblem(`la page GOAT ne répond pas (${what})`);
    });
  };
  // On some pages the product's name lies over the size: the click goes to the size itself.
  await step("taille", size.click({ timeout: 4_000 }).catch(() => size.dispatchEvent("click", {}, { timeout: 4_000 })));
  await step("neuf", page.locator('[data-qa="new_condition"]').first().click({ timeout: 8_000 }));
  await step("offre", page.locator('[data-qa="product_variant_select"]').first().click({ timeout: 8_000 }));
  await step("commande", page.waitForURL(/\/checkout\?.*orderNumber=\d+/, { timeout: 40_000, waitUntil: "domcontentloaded" }));
  const number = new URL(page.url()).searchParams.get("orderNumber")!;
  await step("paiement", payButton(page).waitFor({ state: "visible", timeout: 25_000 }));
  // The page finishes its own checks (currency, country, address) before the total is final.
  await page.waitForTimeout(6_000);
  const got = await page.evaluate(async (n) => {
    const r = await fetch(`/checkout-api/v1/orders/${n}`, { headers: { accept: "application/json" }, credentials: "include" });
    return { status: r.status, text: await r.text() };
  }, number);
  if (got.status === 401) throw new GoatSessionExpired();
  const draft = got.status === 200 ? readDraft(JSON.parse(got.text)) : null;
  if (!draft || draft.number !== number) throw new GoatPageProblem("la commande préparée par GOAT est illisible");
  return draft;
}

const payButton = (page: Page) => page.locator('[data-qa="order_pay_confirm"]:visible').first();

/** One click, one request, and what came of it. */
export async function payDraft(page: Page, door: { gate: PayGate | null }, draft: GoatDraft, onBank: () => void, ms = { answer: ANSWER_MS, bank: BANK_MS }): Promise<PayResult> {
  const gate = payGate(draft.number, draft.totalCents);
  door.gate = gate;
  const answers: PayAnswer[] = [];
  let wake = () => {};
  const tell = (a: PayAnswer) => {
    // The page asks the bank and pays again as soon as it reads this answer: the door must know first.
    if (a.kind === "bank") gate.bankAsked();
    answers.push(a);
    wake();
  };
  // The status is known before the body: a 4xx that says « bank » opens the second passage in time, the bank takes seconds.
  page.on("response", (res) => {
    if (!isPayPath(new URL(res.url()).pathname) || res.request().method() !== "PUT") return;
    void res.text().then((t) => tell(readPayAnswer(res.status(), t)), () => tell(res.ok() ? { kind: "paid" } : { kind: "unknown", reason: "réponse de GOAT illisible" }));
  });
  const next = async (n: number, wait: number): Promise<PayAnswer | null> => {
    const end = Date.now() + wait;
    while (answers.length < n && Date.now() < end) await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, Math.min(1_000, end - Date.now())))]);
    return answers[n - 1] ?? null;
  };
  try {
    const clicked = await payButton(page).click({ timeout: 10_000 }).then(() => true, () => false);
    // A click that failed may still have reached the page: only the door knows what left.
    let a = await next(1, clicked ? ms.answer : 5_000);
    if (!a) return gate.passed() ? { kind: "unknown", reason: "GOAT n'a pas répondu au paiement" } : { kind: "refused", reason: "la page GOAT n'a pas envoyé le paiement (contrôle anti-robot ou page changée)" };
    if (a.kind === "bank") {
      onBank();
      a = await next(2, ms.bank);
      if (!a || a.kind === "bank") return { kind: "unknown", reason: "confirmation bancaire pas terminée" };
    }
    return a;
  } finally {
    door.gate = null;
  }
}

/** Opens GOAT and hands over the prepared order. Up to `tries` proxies to get there; `fn` runs once at most. */
export async function withGoatCheckout<T>(want: { slug: string; sizeUs: string }, fn: (c: GoatCheckout) => Promise<T>, tries = 2): Promise<T> {
  for (let i = 1; ; i++) {
    const { browser, page } = await openGoatBrowser();
    try {
      const door: { gate: PayGate | null } = { gate: null };
      await guard(page, door);
      let draft: GoatDraft;
      try {
        draft = await toDraft(page, want.slug, want.sizeUs);
      } catch (err) {
        if (err instanceof GoatSessionExpired || i >= tries) throw err;
        continue;
      }
      return await fn({ draft, pay: (onBank) => payDraft(page, door, draft, onBank) });
    } finally {
      await browser.close();
    }
  }
}
