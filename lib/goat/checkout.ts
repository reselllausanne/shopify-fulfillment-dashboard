/**
 * One pair on goat.com, from its page to PayPal's, in our own account: size → « Buy New » → « Select » → the order GOAT
 * prepares → « Place Order with PayPal ». Whoever calls reads that order and decides; only `ask` clicks. Nothing here can
 * pay: a person confirms on PayPal's page. Every request that writes to GOAT is stopped unless buyRules.ts lets it through.
 */
import type { Page } from "playwright";
import { mayWrite, PAYPAL_PATH, paypalGate, readDraft, readPaypalAnswer, type GoatDraft, type PaypalAnswer, type PaypalGate } from "./buyRules";
import { GoatSessionExpired, openGoatBrowser } from "./read";

export type GoatCheckout = { draft: GoatDraft; /** Clicks once and brings back PayPal's address. */ ask: () => Promise<PaypalAnswer> };

/** GOAT could not be brought to the payment page: nothing was sent. */
export class GoatPageProblem extends Error {}

export const GOAT_SOLD_OUT = "plus aucun vendeur sur GOAT à cette taille";
const ANSWER_MS = 45_000;
const onGoat = (u: URL) => /(^|\.)goat\.com$/.test(u.hostname);
type Door = { gate: PaypalGate | null };

/** The door is shut (null) until the caller asks for PayPal. The card's request is on no list: it never leaves. */
export async function guard(page: Page, door: Door): Promise<void> {
  await page.route("**/*", (route) => {
    const q = route.request();
    if (["media", "font", "image"].includes(q.resourceType())) return route.abort();
    const u = new URL(q.url());
    // PayPal's page is opened by a person, on their own device.
    if (/(^|\.)paypal\.com$/.test(u.hostname) && q.isNavigationRequest()) return route.abort();
    if (q.method() === "GET" || q.method() === "HEAD" || !onGoat(u) || /^\/cdn-cgi\//.test(u.pathname)) return route.continue();
    const ok = u.pathname === PAYPAL_PATH ? Boolean(door.gate?.allow(q.method(), u.pathname, q.postData())) : mayWrite(q.method(), u.pathname, q.postData());
    return ok ? route.continue() : route.abort();
  });
}

/** The size bar shows seven sizes and hides the others on its left and right: it is moved to the one we want. */
const showSize = (page: Page, sizeUs: string): Promise<void> =>
  page.evaluate((qa) => {
    type Bar = HTMLElement & { swiper?: { slides: ArrayLike<Element>; slideTo: (i: number, ms?: number) => void } };
    const size = document.querySelector(`[data-qa="${qa}"]`);
    const bar = size?.closest(".swiper-container, .swiper") as Bar | null | undefined;
    const i = bar?.swiper ? Array.from(bar.swiper.slides).indexOf(size!.closest(".swiper-slide")!) : -1;
    if (i >= 0) bar!.swiper!.slideTo(Math.max(0, i - 1), 0);
  }, `buy_bar_size_${sizeUs}`);

/**
 * The bar of some models loops: every size is there two or three times, most copies off the screen, where a click never
 * lands (2026-12-30, #7930: « ne répond pas » on a pair on sale at 101 USD). Its copy on the screen is the one to click.
 */
const copyOnScreen = (page: Page, sizeUs: string): Promise<number> =>
  page.evaluate((qa) => {
    const copies = Array.from(document.querySelectorAll(`[data-qa="${qa}"]`));
    return copies.findIndex((el) => {
      const box = el.getBoundingClientRect();
      const bar = el.closest(".swiper-container, .swiper")?.getBoundingClientRect();
      const x = box.x + box.width / 2;
      return x > Math.max(0, bar?.left ?? 0) && x < Math.min(window.innerWidth, bar?.right ?? window.innerWidth);
    });
  }, `buy_bar_size_${sizeUs}`);

async function clickSize(page: Page, sizeUs: string): Promise<void> {
  let i = await copyOnScreen(page, sizeUs);
  if (i < 0) {
    await showSize(page, sizeUs);
    await page.waitForTimeout(500);
    i = await copyOnScreen(page, sizeUs);
  }
  await page.locator(`[data-qa="buy_bar_size_${sizeUs}"]`).nth(Math.max(0, i)).click({ timeout: 8_000 });
}

async function readOrder(page: Page, number: string): Promise<GoatDraft> {
  const got = await page.evaluate(async (n) => {
    const r = await fetch(`/checkout-api/v1/orders/${n}`, { headers: { accept: "application/json" }, credentials: "include" });
    return { status: r.status, text: await r.text() };
  }, number);
  if (got.status === 401) throw new GoatSessionExpired();
  const draft = got.status === 200 ? readDraft(JSON.parse(got.text)) : null;
  if (!draft || draft.number !== number) throw new GoatPageProblem("la commande préparée par GOAT est illisible");
  return draft;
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
  await step("taille", clickSize(page, sizeUs));
  await step("neuf", page.locator('[data-qa="new_condition"]').first().click({ timeout: 8_000 }));
  const offer = page.locator('[data-qa="product_variant_select"]').first();
  await offer.or(page.locator('[data-qa="oos_want_btn"]').first()).first().waitFor({ state: "visible", timeout: 8_000 }).catch(() => null);
  if (!(await offer.isVisible()) && (await page.locator('[data-qa="oos_want_btn"]').first().isVisible())) throw new GoatPageProblem(GOAT_SOLD_OUT);
  await step("offre", offer.click({ timeout: 8_000 }));
  await step("commande", page.waitForURL(/\/checkout\?.*orderNumber=\d+/, { timeout: 40_000, waitUntil: "domcontentloaded" }));
  const number = new URL(page.url()).searchParams.get("orderNumber")!;
  await step("paiement", paypalChoice(page).waitFor({ state: "visible", timeout: 25_000 }));
  // The page finishes its own checks (currency, country, address) before the total is final.
  await page.waitForTimeout(6_000);
  return readOrder(page, number);
}

const paypalChoice = (page: Page) => page.locator('[data-qa="checkout_payment_selector_option_paypal"]:visible').first();
/** Only this wording: the card's own button says « Securely Place Order ». */
const paypalButton = (page: Page) => page.locator("button:visible", { hasText: /^\s*Place Order with PayPal\s*$/ }).first();

/** Chooses PayPal, clicks once, and brings back the address GOAT gives. Nothing is debited by this. */
export async function askPaypal(page: Page, door: Door, draft: GoatDraft, ms = ANSWER_MS): Promise<PaypalAnswer> {
  const no = (reason: string): PaypalAnswer => ({ kind: "refused", reason });
  try {
    await paypalChoice(page).click({ timeout: 8_000 });
    await paypalButton(page).waitFor({ state: "visible", timeout: 15_000 });
  } catch {
    return no("GOAT ne propose pas PayPal pour cette paire");
  }
  // GOAT's page leaves for PayPal at once and takes the answer's text with it: the address is read on the way out (the
  // guard stops that departure). Only a refusal still has a text to read.
  const answer = Promise.race([
    page.waitForRequest((r) => r.isNavigationRequest() && new URL(r.url()).hostname === "www.paypal.com", { timeout: ms }).then((r) => readPaypalAnswer(200, JSON.stringify(r.url())), () => no("GOAT n'a pas donné le lien PayPal")),
    page.waitForResponse((r) => new URL(r.url()).pathname === PAYPAL_PATH && !r.ok(), { timeout: ms }).then(async (r) => readPaypalAnswer(r.status(), await r.text().catch(() => "")), () => new Promise<PaypalAnswer>(() => {})),
  ]);
  door.gate = paypalGate(draft.number);
  try {
    await paypalButton(page).click({ timeout: 10_000 }).catch(() => null);
    return await answer;
  } finally {
    door.gate = null;
  }
}

/** Opens GOAT and hands over the prepared order. Up to `tries` proxies to get there; `fn` runs once at most. */
export async function withGoatCheckout<T>(want: { slug: string; sizeUs: string }, fn: (c: GoatCheckout) => Promise<T>, tries = 2): Promise<T> {
  for (let i = 1; ; i++) {
    const { browser, page } = await openGoatBrowser();
    try {
      const door: Door = { gate: null };
      await guard(page, door);
      let draft: GoatDraft;
      try {
        draft = await toDraft(page, want.slug, want.sizeUs);
      } catch (err) {
        if (err instanceof GoatSessionExpired || i >= tries || (err as Error).message === GOAT_SOLD_OUT) throw err;
        continue;
      }
      return await fn({ draft, ask: () => askPaypal(page, door, draft) });
    } finally {
      await browser.close();
    }
  }
}
