import { stripUsTitlePrefix } from "@/galaxus/kickdb/sizeResolve";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { prisma } from "@/app/lib/prisma";
import { checkoutPageSizeEu, euSizesDiffer, kickdbSizeVerdict, sizeUsFromKickdb } from "@/lib/stockxAutoCheckout/kickdbSizeUs";
import {
  nextStockxPlaywrightProxy,
  stockxBrowserProxyMode,
  type PlaywrightProxyConfig,
} from "@/lib/stockxPlaywrightProxy";
import { stockxAccountFiles } from "@/lib/stockxSessionRefresh";
import {
  attachStockxBandwidthGuard,
  type BandwidthTracker,
} from "@/lib/stockxBandwidthGuard";
import { connectWarmBrowser } from "@/lib/stockxWarmBrowser";
import { killChromeForUserDataDir } from "@/lib/stockxBrowserProcess";
import {
  extractPaymentSnippet,
  isCardDeclined,
  isPaymentRefused,
  CARD_DECLINED_REASON,
  PAYMENT_NOT_COMPLETED_PREFIX,
} from "@/lib/stockxPaymentDiag";
import { linkedBuyBlocksNewPurchase } from "@/lib/stockxBuyer/refundRelease";
import { reviewPageStillOpen } from "@/lib/stockxBuyer/policy";
import { withRebuyClaim } from "@/lib/stockxBuyer/rebuyClaim";
import { promoAccountForShopifyCheckout } from "@/lib/stockxBuyer/shopifyStockxAccount";
import { applyOneStockxPromo } from "@/lib/stockxPromo/apply";
import { markPromoUsed, releasePromoHold } from "@/lib/stockxPromo/store";
import {
  chooseLane,
  chooseLaneByCsAtMargin,
  chooseLaneByGalaxusExpressFirst,
  chooseLaneByGalaxusNoLoss,
  classifyEmptyLaneReason,
  classifyLaneLabel,
  isNoSellersPage,
  isRegionRefusedPage,
  REGION_REFUSED_DETAIL,
  isBidModeBody,
  isSizeGridBody,
  euSizeTilePattern,
  usSizeTilePattern,
  countDistinctShippingTierInText,
  extractCheckoutSubtotalChf,
  GALAXUS_CSAT_MIN_MARGIN,
  isExpressFamily,
  LANE_MIN_ALL_IN_CHF,
  laneMatchesSubtotal,
  laneMarginPct,
  marginOk,
  moneyToNumber,
  parseLaneCardsFromText,
  parseSingleXpressItemPriceChf,
} from "@/lib/stockxAutoCheckout/chooseLane";
import { laneTotalMoved, liveQuoteDrift, type LiveQuoteHint } from "@/lib/stockxAutoCheckout/liveQuote";
import { ensureStockxDisplayChf } from "@/lib/stockxAutoCheckout/displayCurrency";
import {
  detectShopifyExpress,
  desiredStockxLaneFromShopify,
} from "@/lib/stockxAutoCheckout/detectShopifyExpress";
import {
  apparelLetterSize,
  buildStockxBuyUrl,
  buildStockxCheckoutBuyUrl,
  convertEuToUs,
  isStockxOneSizeToken,
  stockxCheckoutSizeToken,
  stockxSizeQueryFromKickdbLabel,
  inferBrandFromTitle,
  preferPlainKickdbUsOverYouth,
} from "@/lib/stockxAutoCheckout/sizeUsFallback";
import { linkStockxBuyToShopify } from "@/lib/stockxAutoCheckout/linkAfterBuy";
import { galaxusLinkFailResult, linkStockxBuyToGalaxus } from "@/lib/stockxAutoCheckout/linkAfterBuyGalaxus";
import type { GalaxusBuyCandidate } from "@/lib/stockxAutoCheckout/galaxusBuyCandidates";
import { recoverStockxOrderNumberFromBuyingListText } from "@/lib/stockxAutoCheckout/recoverOrderNumberFromBuyingList";
import {
  findUnlinkedStockxMatches,
  prebuyBlocksNewPurchase,
  prebuySkipGmailFromEnv,
  runPrebuyDedupeCheck,
  sizeFromSku,
} from "@/lib/stockxAutoCheckout/prebuyDedupe";
import { isClearlyNotStockxBuyable } from "@/lib/stockxAutoCheckout/nonStockxBuyable";
import {
  MAX_ALL_IN_CHF,
  SHOPIFY_MAX_ALL_IN_CHF,
  MAX_LOSS_PCT,
  type StockxDesiredLane,
  type StockxLaneCard,
  type StockxLaneLabel,
  type StockxNeedsHumanPayload,
  type StockxNeedsHumanReason,
} from "@/lib/stockxAutoCheckout/types";

const DATA_DIR = path.join(process.cwd(), ".data");
const STATE_FILE = path.join(DATA_DIR, "stockx-checkout-state.json");

export type StockxCheckoutPreview = {
  previewId: string;
  createdAt: string;
  orderName: string;
  shopifyLineItemId: string | null;
  title: string;
  sku: string;
  sizeEU: string;
  sizeUS: string | null;
  saleChf: number | null;
  slug: string;
  productUrl: string;
  buyUrl: string | null;
  desiredLane: StockxDesiredLane;
  shopifyExpress: boolean;
  lane: StockxLaneLabel;
  lanes: StockxLaneCard[];
  itemChf: number | null;
  feesChf: number | null;
  shippingChf: number | null;
  totalChf: number | null;
  eta: string | null;
  payButton: string | null;
  withinCap: boolean;
  marginOk: boolean;
  maxAllInChf: number;
  screenshotRel: string;
  screenshotDataUrl: string | null;
  snippet: string;
};

export type StockxLastAutoBatch = {
  at: string;
  dryRun: boolean;
  scannedOrders: number;
  attempted: number;
  bought: number;
  emailed: number;
  skipped: number;
  emailSent: boolean;
  boughtItems: Array<{
    orderName: string;
    lineItemId: string | null;
    stockxOrderNumber?: string | null;
    totalChf?: number | null;
    detail?: string | null;
  }>;
  emailedItems: Array<{
    orderName: string;
    lineItemId: string | null;
    reason: string;
    reasonFr: string;
    title: string;
    sizeEU?: string | null;
    saleChf: number | null;
    desiredLane: string;
  }>;
};

type StoredState = {
  preview: StockxCheckoutPreview | null;
  lastConfirm: {
    at: string;
    orderName: string;
    totalChf: number | null;
    stockxOrderNumber: string | null;
    ok: boolean;
    error: string | null;
  } | null;
  lastAutoBatch?: StockxLastAutoBatch | null;
};

function extractChfAmounts(text: string): number[] {
  const out: number[] = [];
  for (const match of text.matchAll(/(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/gi)) {
    const n = moneyToNumber(match[1]);
    if (n != null) out.push(n);
  }
  return out;
}

async function readState(): Promise<StoredState> {
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as StoredState;
    return {
      preview: parsed.preview ?? null,
      lastConfirm: parsed.lastConfirm ?? null,
      lastAutoBatch: parsed.lastAutoBatch ?? null,
    };
  } catch {
    return { preview: null, lastConfirm: null, lastAutoBatch: null };
  }
}

export async function saveStockxLastAutoBatch(batch: StockxLastAutoBatch): Promise<void> {
  const state = await readState();
  state.lastAutoBatch = batch;
  await writeState(state);
}

async function captureAutoScreenshot(page: Page, tag: string): Promise<string | null> {
  const safe = tag.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
  const rel = `stockx-auto-${safe}-${Date.now().toString(36)}.png`;
  const abs = path.join(DATA_DIR, rel);
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await page.screenshot({ path: abs, fullPage: true });
    return rel;
  } catch {
    return null;
  }
}

async function writeState(state: StoredState): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

async function dismissNoise(page: Page) {
  const profile = page.getByText(/Profile error occurred/i).first();
  if (await profile.isVisible({ timeout: 400 }).catch(() => false)) {
    await page.getByRole("button", { name: /^OK$/ }).first().click().catch(() => undefined);
    await page.waitForTimeout(300);
  }
  for (const name of [/Close Location Selector/i, /J.accepte/i, /Accept All/i, /Tout accepter/i, /Got it/i]) {
    const btn = page.getByRole("button", { name }).first();
    if (await btn.isVisible({ timeout: 700 }).catch(() => false)) {
      await btn.click().catch(() => undefined);
      await page.waitForTimeout(250);
    }
  }
}

/**
 * Last look before the price is read: StockX prints the chosen EU size on its /buy page. Another size than the
 * one sold is never bought, whatever its price (order 219329350: EU 43 1/3 opened for a sold EU 41 1/3).
 */
async function wrongSizeOnBuyPage(page: Page, sizeEU: string): Promise<string | null> {
  if (!/\/buy\//i.test(page.url())) return null;
  const shown = checkoutPageSizeEu(await page.locator("body").innerText().catch(() => ""));
  if (!shown || !euSizesDiffer(shown, sizeEU)) return null;
  console.warn(`[STOCKX-SIZE] wrong size on /buy: page EU ${shown}, sold EU ${sizeEU} ${page.url()}`);
  return `page shows EU ${shown}, sold EU ${sizeEU.replace(/^EU\s*/i, "")}`;
}

/**
 * /buy/<slug>?size=<token> sometimes lands on the size picker (token not recognised:
 * toddler, women's, odd EU→US map). Click the EU tab then the exact "EU <size>" tile
 * instead of failing as proxy_blank. Returns true when the picker is gone (lanes load).
 */
async function resolveBuyPageSizeGrid(
  page: Page,
  sizeEU: string,
  sizeUsToken?: string | null
): Promise<boolean> {
  const size = sizeEU.replace(/^EU\s*/i, "").trim();
  if (!size) return false;
  let body = await page.locator("body").innerText().catch(() => "");
  if (!isSizeGridBody(body)) return false;
  // 1) Reload with the raw EU token (?size=43 works on EU-sized products; the EU→US map
  //    token is what landed us on the picker). Verified live on Mihara Hank OG.
  try {
    const u = new URL(page.url());
    if (/\/buy\//i.test(u.pathname) && u.searchParams.get("size") !== size) {
      const origUrl = page.url();
      u.searchParams.set("size", size);
      console.warn(`[STOCKX-CHECKOUT] size grid on /buy — retry with EU token ?size=${size}`);
      await page.goto(u.toString(), { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => undefined);
      await page.waitForTimeout(3500);
      body = await page.locator("body").innerText().catch(() => "");
      // Accept only if StockX echoes the EU size ("Size: EU 43"). Unknown token → bare offer
      // page that looks like "no sellers" — a false OOS. Then fall back to the tile click.
      const echoed = new RegExp(`(?:Size|Taille)\\s*[:：]?\\s*EU\\s*${size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\d.,/])`, "i");
      if (!isSizeGridBody(body) && echoed.test(body)) return true;
      await page.goto(origUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => undefined);
      await page.waitForTimeout(3000);
      body = await page.locator("body").innerText().catch(() => "");
      if (!isSizeGridBody(body)) return true;
    }
  } catch {
    /* fall through to tile click */
  }
  console.warn(`[STOCKX-CHECKOUT] size grid on /buy — clicking EU ${size}`);
  const clickables = "button,[role=tab],[role=radio],[role=option],[role=button],label,li,a,div";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const euTab = page.locator(clickables).filter({ hasText: /^\s*EU\s*$/ }).first();
    if (await euTab.isVisible({ timeout: 1500 }).catch(() => false)) {
      await euTab.click().catch(() => undefined);
      await page.waitForTimeout(600);
    }
    // innerText keeps the newline between "EU 38" and the price (FR: "76 CHF", EN: "CHF 76"),
    // so "EU 38" never matches "EU 38.5" / "EU 3876 CHF" by accident.
    const marked = await page
      // A real function: a string evaluate ignores its argument, so srcs was undefined and no tile
      // was ever marked (NB 990v5 W, 23.12).
      .evaluate(
        (srcs: string[]) => {
          const res = srcs.map((s) => new RegExp(s, "i"));
          const nodes = Array.from(document.querySelectorAll("button,[role=option],[role=radio],[role=button],li,label,a,div,span"));
          // First pattern with a hit wins (EU tile, then the US tile when the product has no EU tab).
          let hits: Element[] = [];
          for (const re of res) {
            hits = nodes.filter((n) => re.test(((n as HTMLElement).innerText || "").trim()));
            if (hits.length) break;
          }
          hits.sort((a, b) => ((a as HTMLElement).innerText || "").length - ((b as HTMLElement).innerText || "").length);
          document.querySelectorAll("[data-pw-size-tile]").forEach((n) => n.removeAttribute("data-pw-size-tile"));
          if (!hits[0]) return false;
          hits[0].setAttribute("data-pw-size-tile", "1");
          return true;
        },
        [euSizeTilePattern(size).source, ...(sizeUsToken ? [usSizeTilePattern(sizeUsToken).source] : [])]
      )
      .catch(() => false);
    if (marked) {
      const tile = page.locator('[data-pw-size-tile="1"]').first();
      await tile.scrollIntoViewIfNeeded().catch(() => undefined);
      const clicked = await tile.click({ timeout: 8000 }).then(() => true).catch(() => false);
      if (!clicked) {
        // Div tile (no button/li role) or covered by overlay: click its centre.
        const box = await tile.boundingBox().catch(() => null);
        if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => undefined);
      }
    }
    await page.waitForTimeout(2500);
    body = await page.locator("body").innerText().catch(() => "");
    if (!isSizeGridBody(body)) return true;
  }
  console.warn(`[STOCKX-CHECKOUT] size grid: EU ${size}${sizeUsToken ? ` / US ${sizeUsToken}` : ""} tile not clickable`);
  return false;
}

async function selectSizeEuOrUs(
  page: Page,
  sizeEU: string,
  sizeUS: string | null
): Promise<{ ok: boolean; used: "EU" | "US" | null }> {
  const size = sizeEU.replace(/^EU\s*/i, "").trim();
  // Cagoule / LEGO / plush: no size, or a single One Size tile. Do not walk the EU chart.
  if (isStockxOneSizeToken(size) && isStockxOneSizeToken(sizeUS)) {
    await dismissNoise(page);
    const body = await page.locator("body").innerText().catch(() => "");
    if (!isSizeGridBody(body)) return { ok: true, used: null };
    const tile = page
      .getByRole("button", { name: /^(?:one[\s-]*size|os|o\/s|taille unique)$/i })
      .first();
    if (await tile.isVisible({ timeout: 1500 }).catch(() => false)) {
      await tile.click().catch(() => undefined);
      return { ok: true, used: null };
    }
    const buy = page.getByRole("button", { name: /Acheter maintenant|Buy Now|Buy$/i }).first();
    if (await buy.isVisible({ timeout: 1500 }).catch(() => false)) return { ok: true, used: null };
    return { ok: false, used: null };
  }
  // Apparel letter sizes (S/M/L…) — StockX shows "S" / "US S", not EU footwear tabs.
  // Prefer letter click before EU numeric path (convertEuToUs already passthroughs these).
  const letter =
    sizeUS && /^(XX?S|S|M|L|XX?L|XXXL|[2-4]XL)$/i.test(sizeUS)
      ? sizeUS.toUpperCase()
      : /^(XX?S|S|M|L|XX?L|XXXL|[2-4]XL)$/i.test(size)
        ? size.toUpperCase()
        : null;
  if (letter) {
    // Deep-link ?size=S / buy page already sized → Buy Now without picker.
    // Reject size=Tout / empty — that is NOT selected (false-OK caused apparel size_us_map).
    const urlSized = (u: string) =>
      new RegExp(`[?&]size=${letter}\\b`, "i").test(u) && !/[?&]size=Tout\b/i.test(u);
    const sizeAlreadyLocked = async () => {
      const body = await page.locator("body").innerText().catch(() => "");
      // FR/EN "Taille : S" / "Size: M" — not "Taille : Tout" / "All".
      return new RegExp(
        String.raw`(?:Taille|Size)\s*[:：]?\s*(?:US\s*)?${letter}\b`,
        "i"
      ).test(body) && !/(?:Taille|Size)\s*[:：]?\s*(?:Tout|All)\b/i.test(body);
    };
    const buyReady = page.getByRole("button", { name: /Acheter maintenant|Buy Now|Buy$/i }).first();
    await dismissNoise(page);
    if (urlSized(page.url())) {
      return { ok: true, used: "US" };
    }
    if ((await sizeAlreadyLocked()) && (await buyReady.isVisible({ timeout: 1500 }).catch(() => false))) {
      return { ok: true, used: "US" };
    }

    const letterRe = new RegExp(
      `^(US\\s*)?${letter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "i"
    );
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      // Wait for size UI / Buy Now to finish shimmer-loading (apparel PDP often laggy).
      await page
        .waitForFunction(
          `() => {
            const t = (document.body && document.body.innerText) || "";
            return /\\b(Taille|Size)\\b/i.test(t) || /Acheter maintenant|Buy Now/i.test(t);
          }`,
          { timeout: 12_000 }
        )
        .catch(() => undefined);
      await page
        .getByRole("button", { name: /Taille|Size/i })
        .first()
        .click({ timeout: 8000 })
        .catch(() => undefined);
      await page.waitForTimeout(900);
      const usTab = page.getByRole("button", { name: /^US$/ }).first();
      if (await usTab.isVisible({ timeout: 1000 }).catch(() => false)) {
        await usTab.click();
        await page.waitForTimeout(400);
      }
      // Buttons, role=option, and plain clickable tiles (StockX apparel grid).
      const candidates = [
        page.getByRole("button", { name: letterRe }),
        page.getByRole("option", { name: letterRe }),
        page.locator("button,div[role=button],div[role=option],label,li").filter({ hasText: letterRe }),
      ];
      for (const loc of candidates) {
        const el = loc.first();
        if (await el.isVisible({ timeout: 1200 }).catch(() => false)) {
          await el.click().catch(() => undefined);
          await page.waitForTimeout(500);
          if (urlSized(page.url()) || (await sizeAlreadyLocked())) {
            return { ok: true, used: "US" };
          }
        }
      }
      // DOM evaluate fallback. Apparel tiles are often a plain div/span, not a button.
      const clicked = await page
        .evaluate(
          (letter: string) => {
            const re = new RegExp("^(US\\s*)?" + letter + "$", "i");
            const nodes = Array.from(document.querySelectorAll("button,a,div,span,li,label,p"));
            const hits = nodes.filter((n) => re.test((n.textContent || "").replace(/\s+/g, " ").trim()));
            hits.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
            const el = hits[0] as HTMLElement | undefined;
            if (!el) return false;
            if (typeof el.click === "function") el.click();
            el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
            return true;
          },
          letter
        )
        .catch(() => false);
      if (clicked) {
        await page.waitForTimeout(600);
        if (urlSized(page.url()) || (await sizeAlreadyLocked())) {
          return { ok: true, used: "US" };
        }
      }
      // Deep-link nudge then retry.
      try {
        const u = new URL(page.url());
        u.searchParams.set("size", letter);
        if (!urlSized(page.url())) {
          await page.goto(u.toString(), { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
          await page.waitForTimeout(1000);
        }
      } catch {
        /* ignore */
      }
    }
    // Only accept Buy Now if size is actually locked — never on "Tout".
    if (
      (urlSized(page.url()) || (await sizeAlreadyLocked())) &&
      (await buyReady.isVisible({ timeout: 1500 }).catch(() => false))
    ) {
      return { ok: true, used: "US" };
    }
    const dropdownLocked = async () => {
      const fromSelect = await page.locator("select").first().inputValue().catch(() => "");
      if (new RegExp(`^${letter}$`, "i").test(fromSelect.trim())) return true;
      const combo = await page.getByRole("combobox").first().innerText().catch(() => "");
      return new RegExp(`^${letter}$`, "i").test(combo.trim());
    };
    if (
      (await dropdownLocked()) &&
      (await buyReady.isVisible({ timeout: 2000 }).catch(() => false))
    ) {
      return { ok: true, used: "US" };
    }
    const sample = await page
      .evaluate(
        `() => {
          const out = [];
          for (const n of document.querySelectorAll("button,div,span,li,a,p")) {
            const t = (n.textContent || "").replace(/\\s+/g, " ").trim();
            if (t && t.length <= 14) out.push(t);
          }
          return Array.from(new Set(out)).slice(0, 50).join(" | ");
        }`
      )
      .catch(() => "");
    console.log(`[STOCKX-SIZE] apparel miss letter=${letter} url=${page.url()} tiles=${sample}`);
    // Fall through — may still be numeric EU on rare listings.
  }
  // One-size / OS accessories — no size picker; Buy Now already sized.
  if (/^(os|one\s*size|o\/s|onesize|-)$/i.test(size)) {
    const buy = page.getByRole("button", { name: /Acheter maintenant|Buy Now|Buy$/i }).first();
    if (await buy.isVisible({ timeout: 4000 }).catch(() => false)) {
      return { ok: true, used: null };
    }
    // No Taille/Size control → treat as OS (Buy Now may still be below fold).
    const sizeCtl = page.getByRole("button", { name: /Taille|Size/i }).first();
    const hasSize = await sizeCtl.isVisible({ timeout: 1200 }).catch(() => false);
    if (!hasSize) {
      const buyInDom = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll("button,a,[role=button]"));
        return nodes.some((n) =>
          /acheter maintenant|buy now/i.test((n.textContent || "").replace(/\s+/g, " "))
        );
      });
      if (buyInDom) return { ok: true, used: null };
    }
  }
  await page.getByRole("button", { name: /Taille|Size/i }).first().click({ timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(700);

  const euTab = page.getByRole("button", { name: /^EU$/ }).first();
  const hasEuTab = await euTab.isVisible({ timeout: 1000 }).catch(() => false);
  if (hasEuTab) {
    await euTab.click();
    await page.waitForTimeout(400);
    const re = new RegExp(`^EU\\s*${size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\s*2\\/3)`);
    const exact = page.locator("button").filter({ hasText: re }).first();
    if (await exact.count()) {
      await exact.click();
      return { ok: true, used: "EU" };
    }
    // loose EU click
    const loose = page
      .locator("button")
      .filter({ hasText: new RegExp(`EU\\s*${size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i") })
      .first();
    if (await loose.isVisible({ timeout: 800 }).catch(() => false)) {
      await loose.click();
      return { ok: true, used: "EU" };
    }
  } else {
    // EU-only charts (Moon Boot "EU 39/41") have no EU/US tabs: the tiles are EU already.
    // Tile text runs into the price ("EU 39/41189 CHF"): only a decimal or a third may not follow.
    const re = new RegExp(`^\\s*EU\\s*${size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![.,/]\\d)(?!\\s*[12]\\/3)`);
    const tile = page.locator("button,[role=button],[role=option],[role=radio]").filter({ hasText: re }).first();
    if (await tile.isVisible({ timeout: 800 }).catch(() => false)) {
      await tile.click();
      return { ok: true, used: "EU" };
    }
    const label = page.getByText(new RegExp(`^\\s*EU\\s*${size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`)).first();
    if (await label.isVisible({ timeout: 800 }).catch(() => false)) {
      await label.click({ timeout: 5000 });
      return { ok: true, used: "EU" };
    }
  }

  if (!sizeUS) return { ok: false, used: null };

  const usTab = page.getByRole("button", { name: /^US$/ }).first();
  if (await usTab.isVisible({ timeout: 1000 }).catch(() => false)) {
    await usTab.click();
    await page.waitForTimeout(400);
  }
  // Women's deep-link uses "8W" but picker often shows plain "8" / "US 8".
  const usVariants = Array.from(
    new Set(
      [
        sizeUS,
        sizeUS.replace(/W$/i, ""),
        /^\d+(\.\d+)?$/.test(sizeUS) ? `${sizeUS}W` : null,
      ].filter((v): v is string => Boolean(v && String(v).trim()))
    )
  );
  for (const variant of usVariants) {
    const usRe = new RegExp(
      `^(US\\s*)?${variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "i"
    );
    const usBtn = page.locator("button").filter({ hasText: usRe }).first();
    if (await usBtn.count()) {
      await usBtn.click();
      return { ok: true, used: "US" };
    }
  }
  return { ok: false, used: null };
}

async function clickBuyNow(page: Page) {
  const candidates = [
    page.getByRole("button", { name: /Acheter maintenant/i }),
    page.getByRole("link", { name: /Acheter maintenant/i }),
    page.getByRole("button", { name: /Buy Now/i }),
    page.getByRole("link", { name: /Buy Now/i }),
    page.locator("button,a,[role=button]").filter({ hasText: /Acheter maintenant|Buy Now/i }),
    page.locator('[data-testid*="buy" i]'),
  ];
  for (const loc of candidates) {
    const el = loc.last();
    if (await el.isVisible({ timeout: 1500 }).catch(() => false)) {
      const disabled = await el.isDisabled().catch(() => false);
      if (!disabled) {
        await el.click();
        return true;
      }
    }
  }
  const clicked = Boolean(
    await page.evaluate(
      [
        "(function(){",
        "  var nodes = Array.prototype.slice.call(document.querySelectorAll('button,a,[role=button]'));",
        "  var hit = null;",
        "  for (var i = 0; i < nodes.length; i++) {",
        "    var t = (nodes[i].textContent || '').replace(/\\s+/g, ' ');",
        "    if (/acheter maintenant|buy now/i.test(t)) { hit = nodes[i]; break; }",
        "  }",
        "  if (!hit) return false;",
        "  hit.click();",
        "  return true;",
        "})()",
      ].join("\n")
    )
  );
  return !!clicked;
}

/**
 * Shopify order name → time the real Place Order click was attempted. Whatever the page or the
 * browser says afterwards (crash, "no charge", wrong lane), StockX may hold a paid order.
 */
export const shopifyPlaceOrderClicks = new Map<string, number>();

const PLACE_ORDER_NAME =
  /Passer la commande|Passer commande|Place Order|Pay now|Payer maintenant|Payer|Submit order|Confirm order|Commander/i;

/**
 * Pay button. "Passer la commande" is not matched by "Passer commande". Never Confirm Offer.
 * While StockX recomputes the total it reads « Loading... Passer commande »: a click then does nothing, and the buyer
 * waited 5 minutes for a purchase that did not exist (3 of 3, #8357 and #7653 on 2026-12-29). Not ready = not clicked.
 */
export async function clickPlaceOrder(page: Page, opts?: { dry?: boolean; readyMs?: number }): Promise<boolean> {
  const buttons = page.getByRole("button", { name: PLACE_ORDER_NAME });
  const n = await buttons.count().catch(() => 0);
  for (let i = 0; i < n; i += 1) {
    const btn = buttons.nth(i);
    const read = async () => ((await btn.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    let label = await read();
    if (/confirm offer/i.test(label)) continue;
    if (!(await btn.isVisible().catch(() => false))) continue;
    const until = Date.now() + (opts?.dry ? 0 : opts?.readyMs ?? 20_000);
    while (/loading|chargement/i.test(label) && Date.now() < until) {
      await page.waitForTimeout(500);
      label = await read();
    }
    if (/loading|chargement/i.test(label)) {
      if (!opts?.dry) console.warn("[STOCKX-CHECKOUT] place order button still loading: not clicked");
      return false;
    }
    if (opts?.dry) return true;
    await btn.scrollIntoViewIfNeeded().catch(() => undefined);
    await btn.click({ force: true });
    console.warn(`[STOCKX-CHECKOUT] place order click label=${label.slice(0, 80)}`);
    return true;
  }
  const clicked = String(
    await page.evaluate(
      [
        "(function(dry){",
        "  var re = /passer la commande|passer commande|place order|pay now|payer maintenant|\\bpayer\\b|submit order|confirm order|\\bcommander\\b/i;",
        "  var nodes = Array.prototype.slice.call(document.querySelectorAll('button,a,[role=button]'));",
        "  var el = null;",
        "  for (var i = 0; i < nodes.length; i++) {",
        "    var t = (nodes[i].textContent || '').replace(/\\s+/g, ' ').trim();",
        "    if (re.test(t) && !/confirm offer/i.test(t)) { el = nodes[i]; break; }",
        "  }",
        "  if (!el) return '';",
        "  if (!dry) el.click();",
        "  return ((el.textContent || '').replace(/\\s+/g, ' ').trim() || 'click').slice(0, 80);",
        "})(" + (opts?.dry ? "true" : "false") + ")",
      ].join("\n")
    )
  );
  if (!clicked) return false;
  console.warn(`[STOCKX-CHECKOUT] place order click label=${clicked}`);
  return true;
}

/**
 * The review step can lag behind the lane page ("Continuer" spinner, 2026-12-12 #7900/#8140):
 * wait for the Place Order button (dry check, never clicks) before reading totals.
 */
async function waitForReviewStep(page: Page, maxMs = 25_000): Promise<boolean> {
  const until = Date.now() + maxMs;
  for (;;) {
    if (await clickPlaceOrder(page, { dry: true })) return true;
    if (Date.now() >= until) return false;
    await page.waitForTimeout(2_500);
  }
}

/**
 * Grid-selected size lands on "Pricing Options" (bid mode: "CHF 96 Buy Now" card, primary
 * button "Review Offer"). Click the Buy Now card so the primary button becomes Review Order.
 */
async function selectBuyNowPricingOption(page: Page): Promise<boolean> {
  const card = page
    .locator("button,[role=radio],div[role=button],label")
    .filter({ hasText: /(?:CHF\s*[\d’',.]+|[\d’',.]+\s*CHF)\s*(?:Buy Now|Acheter maintenant)/i })
    .first();
  if (!(await card.isVisible({ timeout: 2500 }).catch(() => false))) return false;
  await card.scrollIntoViewIfNeeded().catch(() => undefined);
  await card.click({ timeout: 6000 }).catch(() => undefined);
  await page.waitForTimeout(1800);
  return true;
}

/** Why the last clickReviewOrder returned false (goes into the ledger detail). */
let lastReviewDiag = "";

async function clickReviewOrder(page: Page): Promise<boolean> {
  lastReviewDiag = "";
  const byTestId = page.locator('[data-testid="checkout-confirm-button"]').first();
  if (await byTestId.isVisible({ timeout: 6000 }).catch(() => false)) {
    let confirmLabel = ((await byTestId.innerText().catch(() => "")) || "").replace(/\s+/g, " ");
    // Pricing-options page: a real ask exists as "CHF x Buy Now" card → switch to buy mode.
    if (/offer|offre/i.test(confirmLabel) && (await selectBuyNowPricingOption(page))) {
      confirmLabel = ((await byTestId.innerText().catch(() => "")) || "").replace(/\s+/g, " ");
      console.warn(`[STOCKX-CHECKOUT] Buy Now card selected → confirm label="${confirmLabel.slice(0, 40)}"`);
    }
    // Offer pages reuse this button. Review/Confirm Offer is a BID, never a purchase.
    if (/offer|offre/i.test(confirmLabel)) {
      lastReviewDiag = `offer_page label="${confirmLabel.slice(0, 40)}"`;
      return false;
    }
    await byTestId.scrollIntoViewIfNeeded().catch(() => undefined);
    await byTestId.click({ force: true });
    return true;
  }
  const byRole = page
    .getByRole("button", { name: /Vérifier la commande|Confirm and continue|Review Order/i })
    .first();
  if (await byRole.isVisible({ timeout: 2000 }).catch(() => false)) {
    await byRole.click({ force: true });
    return true;
  }
  const clicked = Boolean(
    await page.evaluate(
      [
        "(function(){",
        "  var el = document.querySelector('[data-testid=\"checkout-confirm-button\"]');",
        "  if (!el) {",
        "    var buttons = Array.prototype.slice.call(document.querySelectorAll('button,[role=button],a'));",
        "    for (var i = 0; i < buttons.length; i++) {",
        "      var t = (buttons[i].textContent || '').replace(/\\s+/g, ' ').trim();",
        "      if (t.length > 80) continue;",
        "      if (/v[ée]rifier la commande|confirm and continue|review order/i.test(t) && !/offer|offre/i.test(t)) {",
        "        el = buttons[i];",
        "        break;",
        "      }",
        "    }",
        "  }",
        "  if (!el) return false;",
        "  el.click();",
        "  return true;",
        "})()",
      ].join("\n")
    )
  );
  if (!clicked) {
    const diag = await page
      .evaluate(() => {
        const btns = Array.from(document.querySelectorAll("button"))
          .map((b) => (b.textContent || "").replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 10);
        const body = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 160);
        return `url=${location.pathname}${location.search.slice(0, 60)} buttons=${JSON.stringify(btns)} body="${body}"`;
      })
      .catch(() => "diag_failed");
    lastReviewDiag = diag;
    console.warn(`[STOCKX-CHECKOUT] review button missing ${diag}`.slice(0, 600));
  }
  return clicked;
}

async function parseLanesFromPage(page: Page): Promise<StockxLaneCard[]> {
  const fromDom = await page.evaluate(() => {
    const nodes = Array.from(
      document.querySelectorAll("button,label,div[role=button],div[role=radio],div[role=option]")
    );
    const out: Array<{ rawLabel: string; totalChf: number; eta: string | null }> = [];
    for (const node of nodes) {
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!/\b(Standard|Express|Xpress|Fastest|Expedited)\b/i.test(text)) continue;
      if (!/\d/.test(text) || !/CHF/i.test(text)) continue;
      const labelMatch = text.match(/\b(Standard|Express|Xpress|Fastest|Expedited)\b/i);
      const priceMatch =
        text.match(/CHF\s*(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)/i) ||
        text.match(/(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/i);
      if (!labelMatch || !priceMatch) continue;
      const cleaned = priceMatch[1].replace(/[^\d,.-]/g, "").replace(/\s/g, "").replace(",", ".");
      const totalChf = Number(cleaned);
      if (!Number.isFinite(totalChf) || totalChf < LANE_MIN_ALL_IN_CHF) continue;
      const etaMatch = text.match(/(?:d['’]ici le|by|ETA)\s*([^·|]{3,40})/i);
      out.push({
        rawLabel: labelMatch[1],
        totalChf,
        eta: etaMatch?.[1]?.trim() || null,
      });
    }
    return out;
  });

  const body = await page.locator("body").innerText().catch(() => "");
  const fromText = parseLaneCardsFromText(body);

  const seen = new Set<string>();
  const merged: StockxLaneCard[] = [];
  for (const row of fromDom) {
    const label = classifyLaneLabel(row.rawLabel);
    if (label === "UNKNOWN") continue;
    const key = `${label}:${row.totalChf.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      label,
      rawLabel: row.rawLabel,
      totalChf: row.totalChf,
      eta: row.eta,
    });
  }
  for (const lane of fromText) {
    const key = `${lane.label}:${lane.totalChf.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(lane);
  }
  return merged;
}

/**
 * Browser source as a string so tsx/esbuild keepNames cannot inject `__name`
 * (that helper does not exist in the page, so the click returned ok:false).
 * Playwright runs a string as an expression, so this must be an IIFE, not a function.
 */
function laneClickExpression(price: number, wantStd: boolean): string {
  const args = JSON.stringify({ price, wantStd });
  return `(function(args){
  var price = args.price, wantStd = args.wantStd;
  function parsePrice(t) {
    var m = t.match(/CHF\\s*(\\d{1,3}(?:[’'\\s]\\d{3})*(?:[.,]\\d{2})?)/i) || t.match(/(\\d{1,3}(?:[’'\\s]\\d{3})*(?:[.,]\\d{2})?)\\s*CHF/i);
    if (!m) return null;
    var n = Number((m[1] || m[2]).replace(/[^\\d,.-]/g, "").replace(/\\s/g, "").replace(",", "."));
    return isFinite(n) ? n : null;
  }
  var dateRe = /\\d{1,2}\\s+[A-Za-zÀ-ÿ]{3,}/i;
  var nodes = Array.prototype.slice.call(document.querySelectorAll("label,li,button,div[role=radio],div[role=button],div[role=option],div"));
  var found = [];
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var t = (el.textContent || "").replace(/\\s+/g, " ").trim();
    if (t.length < 8 || t.length > 220) continue;
    if (!/CHF/i.test(t) || !dateRe.test(t)) continue;
    var p = parsePrice(t);
    if (p == null || p < 40) continue;
    found.push({ el: el, p: p, len: t.length });
  }
  var byP = {};
  for (var j = 0; j < found.length; j++) {
    var row = found[j];
    var k = row.p.toFixed(2);
    var prev = byP[k];
    if (!prev || row.len < prev.len) byP[k] = row;
  }
  var sorted = [];
  for (var key in byP) sorted.push(byP[key]);
  sorted.sort(function(a, b) { return a.p - b.p; });
  var target = null;
  for (var s = 0; s < sorted.length; s++) {
    if (Math.abs(sorted[s].p - price) <= 0.51) { target = sorted[s]; break; }
  }
  if (!target && wantStd) target = sorted[0] || null;
  if (!target && !wantStd && sorted.length >= 2) target = sorted.length >= 3 ? sorted[1] : sorted[sorted.length - 1];
  if (!target) return { ok: false, n: sorted.length, prices: sorted.map(function(x) { return x.p; }) };
  target.el.scrollIntoView({ block: "center", inline: "nearest" });
  var input = target.el.matches("input[type=radio]") ? target.el : target.el.querySelector("input[type=radio]");
  if (input) {
    input.click();
    input.checked = true;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (target.el.click) target.el.click();
  var types = ["pointerdown", "mousedown", "mouseup", "click"];
  for (var c = 0; c < types.length; c++) {
    target.el.dispatchEvent(new MouseEvent(types[c], { bubbles: true, cancelable: true, view: window }));
  }
  return { ok: true, n: sorted.length, price: target.p };
})(${args})`;
}

/**
 * Click a shipping card so Sous-total sticks to `lane.totalChf`.
 * StockX FR date-only cards often have NO "Standard/Xpress" label and may not use
 * native radios — rank compact date+CHF cards by price and click that card.
 * Returns true only when live subtotal matches the target (verified).
 */
async function clickLaneCard(page: Page, lane: StockxLaneCard): Promise<boolean> {
  const targetPrice = lane.totalChf;
  const wantStandard = lane.label === "STANDARD";

  const verified = async (): Promise<boolean> => {
    await page.waitForTimeout(900);
    const after = await page.locator("body").innerText().catch(() => "");
    const sub = extractCheckoutSubtotalChf(after);
    return sub != null && Math.abs(sub - targetPrice) <= 0.51;
  };

  // Primary: rank compact shipping cards by CHF, click the one matching target price.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await page.evaluate(laneClickExpression(targetPrice, wantStandard)).catch((e: any) => {
        console.warn(`[STOCKX-CHECKOUT] rank-click failed: ${e?.message || e}`);
        return { ok: false as const };
      });

    console.warn(
      `[STOCKX-CHECKOUT] lane click attempt ${attempt} target=${targetPrice} result=${JSON.stringify(result)}`
    );
    if ((result as { ok?: boolean })?.ok && (await verified())) return true;
    await page.waitForTimeout(400);
  }

  // Fallback: Playwright force-click on compact node containing the CHF amount.
  const priceRe = targetPrice.toFixed(2).replace(".", "[,.]");
  const byPrice = page
    .locator("label,li,button,div[role=radio],div[role=button]")
    .filter({ hasText: new RegExp(`${priceRe}\\s*CHF|CHF\\s*${priceRe}`) })
    .first();
  if (await byPrice.isVisible({ timeout: 1500 }).catch(() => false)) {
    await byPrice.scrollIntoViewIfNeeded().catch(() => undefined);
    await byPrice.click({ force: true }).catch(() => undefined);
    if (await verified()) return true;
  }
  return false;
}

/** Live subtotal matches an EXPRESS lane while we wanted STANDARD → click didn't stick. */
function liveSubtotalLooksLikeExpress(
  subtotalChf: number | null,
  lanes: StockxLaneCard[],
  desired: StockxDesiredLane | null
): boolean {
  if (desired !== "STANDARD" || subtotalChf == null) return false;
  return lanes.some(
    (l) =>
      (l.label === "EXPRESS" || l.label === "EXPEDITED") &&
      Math.abs(l.totalChf - subtotalChf) <= 0.51
  );
}

/**
 * Click lane + require checkout subtotal ≈ picked all-in (fail closed).
 * LIVE price only — never invent cost from confirm OCR.
 */
export async function selectAndVerifyStockxLane(
  page: Page,
  options:
    | { policy: "desired"; desired: StockxDesiredLane; maxAllInChf?: number }
    /** @deprecated Prefer galaxus_express_first (HARD RULE). */
    | { policy: "galaxus_csat"; sellChf: number; maxAllInChf?: number }
    | { policy: "galaxus_express_first"; maxAllInChf?: number }
    /** Night buyer: Express if no loss, else Standard / Express if loss <= MAX_LOSS_PCT (default 10 %). */
    | { policy: "galaxus_noloss"; sellChf: number; maxAllInChf?: number; ignoreMargin?: boolean }
): Promise<
  | { ok: true; lane: StockxLaneCard; lanes: StockxLaneCard[]; pickReason: string; subtotalChf: number }
  | { ok: false; reason: string; lanes: StockxLaneCard[]; detail?: string }
> {
  const maxAllInChf = options.maxAllInChf ?? MAX_ALL_IN_CHF;
  // Galaxus account preference can render euros while the cookie already says CHF.
  // Switch the footer currency to CHF before reading lanes. A leftover euro page
  // must not be parsed as francs (see displayCurrency.ts).
  const display = await ensureStockxDisplayChf(page).catch((e) => {
    console.warn(`[STOCKX-CHECKOUT] display CHF switch failed: ${e?.message || e}`);
    return "unknown" as const;
  });
  if (display === "eur") {
    return {
      ok: false,
      reason: "currency_eur",
      lanes: [],
      detail: "checkout still in EUR after CHF switch — not buying euro prices as CHF",
    };
  }
  // Shipping cards paint late. Product/size chrome alone (~200 chars, gray panel) is NOT
  // ready — require CHF + lane/date/subtotal, or true OOS copy. Reload on skeleton shells.
  const waitShipBody = async (timeoutMs = 28_000) =>
    page
      .waitForFunction(
        `() => {
          const t = (document.body && document.body.innerText) || "";
          const hasChf = /(?:CHF\\s*\\d)|(?:\\d+[.,]\\d{2}\\s*CHF)/i.test(t);
          const noAsk = /aucune demande|no asks?|make an offer|faire une offre/i.test(t);
          if (noAsk && !hasChf) return true;
          if (/no sellers to buy from|there are no sellers|aucun vendeur/i.test(t) && !/Review Order|Place Order/i.test(t)) return true;
          if (!hasChf) return false;
          return (
            /\\b(Standard|Express|Xpress|Fastest|Expedited|Sous[- ]?total|Subtotal)\\b/i.test(t) ||
            /\\d{1,2}\\s+(jan|fév|fev|mar|avr|mai|juin|juil|aoû|aou|sep|oct|nov|déc|dec|janvier|février|mars|avril|juin|juillet|août|septembre|octobre|novembre|décembre)/i.test(t)
          );
        }`,
        { timeout: timeoutMs }
      )
      .then(() => true)
      .catch(() => false);

  let shipReady = await waitShipBody();
  for (let reload = 0; !shipReady && reload < 2; reload += 1) {
    console.warn(
      `[STOCKX-CHECKOUT] checkout shell incomplete (no CHF lanes) — reload ${reload + 1}/2`
    );
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(2800);
    shipReady = await waitShipBody(22_000);
  }
  if (!shipReady) {
    await page.waitForTimeout(2500);
  }
  let body = await page.locator("body").innerText().catch(() => "");
  let lanes = await parseLanesFromPage(page);
  if (!lanes.length && isBidModeBody(body) && (await clickBuyNow(page))) {
    console.warn("[STOCKX-CHECKOUT] page opened on the bid tab → clicked Acheter maintenant");
    await waitShipBody(15_000);
    body = await page.locator("body").innerText().catch(() => "");
    lanes = await parseLanesFromPage(page);
  }
  // Extra settle polls — SPA often injects cards after shell chrome.
  for (let i = 0; !lanes.length && i < 4; i += 1) {
    await page.waitForTimeout(2000);
    body = await page.locator("body").innerText().catch(() => "");
    lanes = await parseLanesFromPage(page);
    if (classifyEmptyLaneReason(body) === "oos_no_ask") break;
  }
  if (!lanes.length && classifyEmptyLaneReason(body) === "proxy_blank" && !isSizeGridBody(body)) {
    try {
      const fs = await import("node:fs/promises");
      const dump = `/app/.data/stockx-lane-dump-${Date.now().toString(36)}.txt`;
      await fs.writeFile(dump, body.slice(0, 8000), "utf8");
      console.warn(`[STOCKX-CHECKOUT] hydrate timeout — dumped ${dump} (${body.length} chars)`);
    } catch {
      console.warn(`[STOCKX-CHECKOUT] hydrate timeout — bodyChars=${body.length}`);
    }
    return {
      ok: false,
      reason: "proxy_blank",
      lanes: [],
      detail: `checkout hydrate timeout — shell/no CHF lanes after reloads (bodyChars=${body.length})`,
    };
  }
  if (!lanes.length) {
    try {
      const fs = await import("node:fs/promises");
      const dump = `/app/.data/stockx-lane-dump-${Date.now().toString(36)}.txt`;
      await fs.writeFile(dump, body.slice(0, 8000), "utf8");
      console.warn(`[STOCKX-CHECKOUT] empty lanes — dumped body ${dump} (${body.length} chars)`);
    } catch {
      console.warn(`[STOCKX-CHECKOUT] empty lanes — bodyChars=${body.length}`);
    }
  }
  const tiersInText = countDistinctShippingTierInText(body, maxAllInChf);

  let picked: StockxLaneCard | null = null;
  let pickReason = "";
  // Single-price Xpress direct-ship: no lane cards; live checkout subtotal is the
  // authoritative all-in (the synthesized lane holds only the item price).
  let singleXpressSynth = false;

  /** Single-ask Xpress checkout (Forte demande / no Standard-Express radios). */
  const trySynthSingleXpress = (): boolean => {
    if (lanes.length > 0) return false;
    if (classifyEmptyLaneReason(body) !== "express_only") return false;
    const itemPriceChf = parseSingleXpressItemPriceChf(body);
    const bodySubtotalChf = extractCheckoutSubtotalChf(body);
    const seedChf =
      itemPriceChf != null && itemPriceChf <= maxAllInChf
        ? itemPriceChf
        : bodySubtotalChf != null && bodySubtotalChf <= maxAllInChf
          ? bodySubtotalChf
          : null;
    if (seedChf == null) return false;
    const synth: StockxLaneCard = {
      label: "EXPRESS",
      rawLabel: "Xpress",
      totalChf: seedChf,
      eta: null,
    };
    lanes = [synth];
    picked = synth;
    singleXpressSynth = true;
    pickReason =
      itemPriceChf != null && itemPriceChf === seedChf
        ? `single-xpress:item=${seedChf}`
        : `single-xpress:subtotal=${seedChf}`;
    console.warn(
      `[STOCKX-CHECKOUT] single-price Xpress — synthesized EXPRESS lane ${seedChf} CHF (live subtotal still gates)`
    );
    return true;
  };

  if (options.policy === "galaxus_noloss") {
    if (!lanes.length && isNoSellersPage(body)) {
      return { ok: false, reason: "oos_no_ask", lanes, detail: isRegionRefusedPage(body) ? REGION_REFUSED_DETAIL : "no sellers (offer-only page, not clicked)" };
    }
    // Wrong size token = size grid ("Select Size"), not a blank page. Needs the exact StockX size.
    if (!lanes.length && /Select Size|Choose Size|Sélectionner la taille/i.test(body) && !/Review Order|Subtotal/i.test(body) && !isNoSellersPage(body)) {
      return { ok: false, reason: "size_grid", lanes, detail: `size grid shown (wrong ?size= token), bodyChars=${body.length}` };
    }
    // Single-price checkout (no lane cards): "Item Price … Subtotal CHF x … Review Order".
    // Label unknown, so apply the strict rule (margin >= 0). Never buy it at a loss.
    if (!lanes.length && /Review Order|Vérifier la commande/i.test(body)) {
      const sub = extractCheckoutSubtotalChf(body);
      if (sub != null) {
        const m1 = laneMarginPct(options.sellChf, sub);
        const ignoreMargin = options.policy === "galaxus_noloss" && options.ignoreMargin === true;
        if (sub > maxAllInChf) {
          return {
            ok: false,
            reason: "cap",
            lanes,
            detail: `single-price subtotal ${sub} > cap ${maxAllInChf}`,
          };
        }
        if (!ignoreMargin && m1 < -MAX_LOSS_PCT) {
          return {
            ok: false,
            reason: "margin_abort",
            lanes,
            detail: `single-price page: subtotal ${sub} vs sell ${options.sellChf} margin ${(m1 * 100).toFixed(1)}%`,
          };
        }
        if (sub <= maxAllInChf) {
          const synth: StockxLaneCard = { label: "EXPRESS", rawLabel: "single-price", totalChf: sub, eta: null };
          lanes = [synth];
          picked = synth;
          singleXpressSynth = true;
          pickReason = `single-price:subtotal=${sub} margin ${(m1 * 100).toFixed(1)}%`;
        } else {
          return { ok: false, reason: "cap", lanes, detail: `single-price subtotal ${sub} > cap ${maxAllInChf}` };
        }
      }
    }
    const pick = picked
      ? ({ ok: true, lane: picked, reason: pickReason } as const)
      : chooseLaneByGalaxusNoLoss(options.sellChf, lanes, {
          maxAllInChf,
          ignoreMargin: options.policy === "galaxus_noloss" && options.ignoreMargin === true,
        });
    if (!pick.ok) {
      // Never synthesize a lane on margin abort (would bypass the no-loss rule).
      if (pick.reason === "margin_abort" || !trySynthSingleXpress()) {
        // Lane cards parsed but none inside cap / min = a price verdict, not a page problem.
        const overCap = pick.reason === "no_lane_under_cap" && lanes.length > 0;
        return {
          ok: false,
          reason: overCap ? "cap" : pick.reason,
          lanes,
          detail: `${pick.detail} lanes=[${lanes.map((l) => `${l.label}:${l.totalChf}`).join(",")}]`,
        };
      }
    } else {
      picked = pick.lane;
      pickReason = pick.reason;
    }
  } else if (options.policy === "galaxus_express_first") {
    const pick = chooseLaneByGalaxusExpressFirst(lanes, {
      maxAllInChf,
      shippingTierInText: tiersInText,
    });
    if (!pick.ok) {
      // Same UI as Shopify single-Xpress: no radio cards, only item+Sous-total.
      // Galaxus HARD RULE is EXPRESS-default → take it.
      if (!trySynthSingleXpress()) {
        return { ok: false, reason: pick.reason, lanes, detail: pick.detail };
      }
    } else {
      picked = pick.lane;
      pickReason = pick.reason;
    }
  } else if (options.policy === "galaxus_csat") {
    const pick = chooseLaneByCsAtMargin(options.sellChf, lanes, {
      maxAllInChf,
      shippingTierInText: tiersInText,
    });
    if (!pick.ok) {
      return { ok: false, reason: pick.reason, lanes, detail: pick.detail };
    }
    picked = pick.lane;
    pickReason = pick.reason;
  } else {
    const pick = chooseLane(options.desired, lanes, maxAllInChf);
    if (!pick.ok) {
      // Lanes parsed empty → distinguish TRUE oos ("aucune demande") from a
      // parser miss where the item is still buyable (Express-only / single price).
      if (pick.reason === "oos" && lanes.length === 0) {
        const refined = classifyEmptyLaneReason(body);
        // SINGLE-PRICE XPRESS direct-ship: no Standard/Express cards, only an item
        // price + "livraison Xpress". Xpress is the ONLY ship option, so synthesize ONE
        // EXPRESS lane regardless of the customer's desired lane (never refuse express
        // when it's the only option; STANDARD orders get a free speed upgrade) and
        // proceed through the normal verify + margin + cap + Place Order path.
        if (refined === "express_only") {
          // Prefer item price; fall back to visible Sous-total when item is missing/
          // under-parsed (e.g. "de 43 CHF" + low ask). Live subtotal still re-gates.
          const itemPriceChf = parseSingleXpressItemPriceChf(body);
          const bodySubtotalChf = extractCheckoutSubtotalChf(body);
          const seedChf =
            itemPriceChf != null && itemPriceChf <= maxAllInChf
              ? itemPriceChf
              : bodySubtotalChf != null && bodySubtotalChf <= maxAllInChf
                ? bodySubtotalChf
                : null;
          if (seedChf != null) {
            const synth: StockxLaneCard = {
              label: "EXPRESS",
              rawLabel: "Xpress",
              totalChf: seedChf,
              eta: null,
            };
            lanes = [synth];
            picked = synth;
            singleXpressSynth = true;
            pickReason =
              itemPriceChf != null && itemPriceChf === seedChf
                ? `single-xpress:item=${seedChf}`
                : `single-xpress:subtotal=${seedChf}`;
            console.warn(
              `[STOCKX-CHECKOUT] single-price Xpress — synthesized EXPRESS lane ${seedChf} CHF (live subtotal still gates)`
            );
          }
        }
        if (!picked) {
          return {
            ok: false,
            reason: refined,
            lanes,
            detail:
              refined === "oos_no_ask"
                ? isRegionRefusedPage(body)
                  ? REGION_REFUSED_DETAIL
                  : "page: aucune demande / no ask — true OOS"
                : refined === "express_only"
                  ? "page shows buyable price/Xpress but STANDARD not parsed"
                  : refined === "proxy_blank"
                    ? `checkout hydrate incomplete — not hard OOS (bodyChars=${body.length})`
                    : `empty lanes, unknown body (bodyChars=${body.length})`,
          };
        }
      } else {
        return { ok: false, reason: pick.reason, lanes };
      }
    }
    // pick.ok OR synthesized single-xpress lane
    if (!picked && pick.ok) {
      picked = pick.lane;
      pickReason = `desired:${options.desired}`;
    }
  }

  if (!picked) {
    return { ok: false, reason: "oos", lanes };
  }

  // Guard "express subtotal while we wanted standard" only when we actually PICKED a
  // standard lane. A deliberate STANDARD→faster upgrade (chooseLane) legitimately shows
  // an express subtotal, so base the check on the picked lane, not the original desire.
  const desiredForVerify: StockxDesiredLane | null =
    picked.label === "STANDARD" ? "STANDARD" : null;

  let clicked = false;
  let verifiedSubtotal: number | null = null;

  // Single-price Xpress: no lane radios to click — skip click thrash (OOM risk) and
  // take live Sous-total as all-in below.
  if (!singleXpressSynth) {
    // Retry click — StockX often keeps Express selected after a soft wrapper click.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      clicked = (await clickLaneCard(page, picked)) || clicked;
      await page.waitForTimeout(attempt === 1 ? 1100 : 1500);
      const after = await page.locator("body").innerText().catch(() => "");
      verifiedSubtotal = extractCheckoutSubtotalChf(after);

      if (liveSubtotalLooksLikeExpress(verifiedSubtotal, lanes, desiredForVerify)) {
        // Fail-closed signal: keep retrying click; do NOT accept Express as STANDARD.
        console.warn(
          `[STOCKX-CHECKOUT] lane click attempt ${attempt}: still Express subtotal=${verifiedSubtotal} want=${picked.totalChf}`
        );
        continue;
      }
      if (verifiedSubtotal != null && laneMatchesSubtotal(picked, verifiedSubtotal)) {
        break;
      }
      // Subtotal 0,00 / missing — wait once more for SPA settle before next click.
      if (verifiedSubtotal == null || verifiedSubtotal < 1) {
        await page.waitForTimeout(900);
        const after2 = await page.locator("body").innerText().catch(() => "");
        verifiedSubtotal = extractCheckoutSubtotalChf(after2);
        if (verifiedSubtotal != null && laneMatchesSubtotal(picked, verifiedSubtotal)) break;
        if (liveSubtotalLooksLikeExpress(verifiedSubtotal, lanes, desiredForVerify)) continue;
      }
    }

    // Still Express while desired STANDARD → hard fail (never Place Order on Express).
    if (liveSubtotalLooksLikeExpress(verifiedSubtotal, lanes, desiredForVerify)) {
      return {
        ok: false,
        reason: "price_moved",
        lanes,
        detail: `STANDARD click did not stick — live subtotal still Express ${verifiedSubtotal} (want ${picked.totalChf}) clicked=${clicked} (${pickReason})`,
      };
    }
  }

  // Single-price Xpress: there are no lane cards to click; the live checkout subtotal
  // is the real all-in (item price + fees/ship). Accept it as the verified total and
  // enforce the cap here; margin is gated downstream on this live subtotal. Fail closed
  // (no item-price fallback) when no live subtotal appears.
  if (singleXpressSynth) {
    // Beat the render race: on high Cloudflare pressure the Xpress subtotal lands as
    // "Loading…" / 0,00 before finalizing. Poll a few more seconds for a real total
    // before fail-closing, so a slow page isn't mistaken for an unbuyable one.
    if (verifiedSubtotal == null || verifiedSubtotal < LANE_MIN_ALL_IN_CHF) {
      for (
        let i = 0;
        i < 6 && (verifiedSubtotal == null || verifiedSubtotal < LANE_MIN_ALL_IN_CHF);
        i += 1
      ) {
        await page.waitForTimeout(1500);
        const t = await page.locator("body").innerText().catch(() => "");
        verifiedSubtotal = extractCheckoutSubtotalChf(t);
      }
    }
    if (verifiedSubtotal == null || verifiedSubtotal < LANE_MIN_ALL_IN_CHF) {
      return {
        ok: false,
        reason: "express_unparsed",
        lanes,
        detail: `single-xpress: no live subtotal (item=${picked.totalChf}) clicked=${clicked}`,
      };
    }
    if (verifiedSubtotal > maxAllInChf) {
      return {
        ok: false,
        reason: "cap",
        lanes,
        detail: `single-xpress all-in ${verifiedSubtotal} > cap ${maxAllInChf} (item=${picked.totalChf})`,
      };
    }
    const lane: StockxLaneCard = { ...picked, totalChf: verifiedSubtotal };
    return { ok: true, lane, lanes: [lane], pickReason, subtotalChf: verifiedSubtotal };
  }

  // fr-CH Sous-total 0,00 until "Vérifier": never invent match from card price when
  // Express is also on page (desired STANDARD) — that masked stuck-Express buys.
  if (verifiedSubtotal == null || verifiedSubtotal < 1) {
    if (desiredForVerify === "STANDARD" && lanes.some((l) => l.label === "EXPRESS")) {
      return {
        ok: false,
        reason: "price_moved",
        lanes,
        detail: `no live subtotal after STANDARD click — refuse card-price fallback (Express also on page) pick=${picked.totalChf} clicked=${clicked} (${pickReason})`,
      };
    }
    verifiedSubtotal = picked.totalChf;
  }

  if (!laneMatchesSubtotal(picked, verifiedSubtotal)) {
    // Xpress upgrade click often fails to stick on date-only FR radios (subtotal stays
    // Standard). If customer desired STANDARD and live subtotal matches the Standard
    // lane, accept Standard — still a correct buy (never slower than paid lane).
    if (
      options.policy === "desired" &&
      options.desired === "STANDARD" &&
      verifiedSubtotal != null &&
      isExpressFamily(picked.label)
    ) {
      const stdLane = lanes.find(
        (l) => l.label === "STANDARD" && laneMatchesSubtotal(l, verifiedSubtotal)
      );
      if (stdLane) {
        console.warn(
          `[STOCKX-CHECKOUT] Xpress upgrade click failed (pick=${picked.totalChf} sub=${verifiedSubtotal}) — fallback Standard ${stdLane.totalChf}`
        );
        return {
          ok: true,
          lane: stdLane,
          lanes,
          pickReason: `${pickReason}+fallback_std`,
          subtotalChf: verifiedSubtotal,
        };
      }
    }
    return {
      ok: false,
      reason: clicked ? "price_moved" : "express_unparsed",
      lanes,
      detail: `lane not verified pick=${picked.totalChf} subtotal=${verifiedSubtotal} clicked=${clicked} (${pickReason})`,
    };
  }

  return { ok: true, lane: picked, lanes, pickReason, subtotalChf: verifiedSubtotal };
}

async function resolveSlugFromSku(sku: string): Promise<string | null> {
  const styleId = sku.split("-")[0]?.trim() || sku.trim();
  if (!styleId) return null;
  const product = await prisma.kickDBProduct.findFirst({
    where: {
      OR: [{ styleId: { equals: styleId, mode: "insensitive" } }, { styleId: { equals: sku, mode: "insensitive" } }],
      urlKey: { not: null },
    },
    select: { urlKey: true },
    orderBy: { updatedAt: "desc" },
  });
  return product?.urlKey?.trim() || null;
}

export type ShopifyLineCtx = {
  shopifyOrderId: string | null;
  orderName: string;
  shopifyLineItemId: string | null;
  title: string;
  sku: string;
  gtin: string | null;
  sizeEU: string;
  saleChf: number | null;
  createdAt: string | null;
  customerEmail: string | null;
  customerFirstName: string | null;
  customerLastName: string | null;
  lineItemImageUrl: string | null;
  deliveryMode: string | null;
  deliveryModeLabel: string | null;
  shippingLineTitles: string[];
  isStorePickup: boolean;
  physicalStockQty: number | null;
  /** Set when a cancel or refund means this line must not be bought. */
  buyBlockReason: string | null;
};

/** The order exists but the line has nothing left to fulfil (shipped, removed, cancelled, refunded). */
export const NO_OPEN_LINE = "no open line";

export async function loadShopifyLine(
  orderName: string,
  lineItemId?: string | null,
  opts?: { strictLine?: boolean }
): Promise<ShopifyLineCtx> {
  const name = orderName.startsWith("#") ? orderName : `#${orderName}`;
  const { POST } = await import("@/app/api/shopify/order-by-name/route");
  const res = await POST(
    new Request("http://local/api/shopify/order-by-name", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderName: name }),
    }) as any
  );
  const json: any = await res.json();
  if (json?.error) throw new Error(`Shopify order ${name} lookup failed: ${String(json.error).slice(0, 120)}`);
  const lines: any[] = Array.isArray(json?.lineItems) ? json.lineItems : [];
  if (!lines.length && json?.found === true) throw new Error(`Shopify order ${name}: ${NO_OPEN_LINE}`);
  if (!lines.length) throw new Error(`Shopify order ${name} not found or empty`);

  const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
  let line = lines[0];
  if (lineItemId) {
    const hit = lines.find((l) => digits(l.lineItemId) === digits(lineItemId));
    if (hit) line = hit;
    // Buying lines[0] for a line that is gone would buy another product of the order.
    else if (opts?.strictLine) throw new Error(`Shopify order ${name} line ${digits(lineItemId)}: ${NO_OPEN_LINE}`);
  }

  const shippingLineTitles = Array.isArray(line.shippingLineTitles)
    ? line.shippingLineTitles.map((t: unknown) => String(t || "")).filter(Boolean)
    : [];

  return {
    shopifyOrderId: String(line.shopifyOrderId || line.orderId || "") || null,
    orderName: String(line.orderName || name),
    shopifyLineItemId: String(line.lineItemId || "") || null,
    title: String(line.title || ""),
    sku: String(line.sku || "").trim(),
    gtin: String(line.gtin || line.barcode || "").trim() || null,
    sizeEU: stripUsTitlePrefix(String(line.sizeEU || line.variantTitle || "")).replace(/^EU\s*/i, "EU ").trim() || "EU ?",
    saleChf: moneyToNumber(String(line.totalPrice ?? line.price ?? "")),
    createdAt: line.createdAt ? String(line.createdAt) : null,
    customerEmail: line.customerEmail ? String(line.customerEmail) : null,
    customerFirstName: line.customerFirstName ? String(line.customerFirstName) : null,
    customerLastName: line.customerLastName ? String(line.customerLastName) : null,
    lineItemImageUrl: line.lineItemImageUrl ? String(line.lineItemImageUrl) : null,
    deliveryMode: line.deliveryMode ?? null,
    deliveryModeLabel: line.deliveryModeLabel ?? null,
    shippingLineTitles,
    isStorePickup: Boolean(line.isStorePickup),
    physicalStockQty:
      line.physicalStockQty != null && Number.isFinite(Number(line.physicalStockQty))
        ? Number(line.physicalStockQty)
        : null,
    buyBlockReason: line.buyBlockReason ? String(line.buyBlockReason) : null,
  };
}

export async function launchStockxContext(options?: {
  /** Prefer LemonPrime sticky (Shopify buy path should pass this). */
  proxy?: PlaywrightProxyConfig | null;
  /** When true (default if STOCKX_BROWSER_PROXY_MODE=always), pick next sticky. */
  useStickyProxy?: boolean;
  /**
   * Chromium profile + token set. Shopify paths omit → `"default"` (`stockx-profile`).
   * Galaxus buy MUST pass `"galaxus"` (`stockx-profile-galaxus`).
   */
  account?: "default" | "galaxus";
  /**
   * Skip warm CDP attach (force cold launch). Used when reminting through a sticky
   * proxy — CDP session cannot take a new proxy mid-flight.
   */
  forceCold?: boolean;
}): Promise<{
  ctx: BrowserContext;
  page: Page;
  proxy: PlaywrightProxyConfig | null;
  bandwidth: BandwidthTracker;
}> {
  const account = options?.account === "galaxus" ? "galaxus" : "default";
  const files = stockxAccountFiles(account);
  // VPS Xvfb / VNC: without DISPLAY Chromium dies. Default :99 like stockx login.
  if (!process.env.DISPLAY) process.env.DISPLAY = ":99";

  const wantSticky =
    options?.useStickyProxy === true ||
    (options?.useStickyProxy !== false && stockxBrowserProxyMode() === "always");
  const proxy =
    options?.proxy !== undefined
      ? options.proxy
      : wantSticky
        ? nextStockxPlaywrightProxy()
        : null;

  // Prefer long-lived warm-daemon CDP. Operator should never need noVNC for buys when
  // the vacation browser is already up. CDP cannot inject a sticky proxy → skip when
  // caller asked for proxy / forceCold.
  if (!options?.forceCold && !proxy) {
    const warm = await connectWarmBrowser(account);
    if (warm) {
      const bandwidth = attachStockxBandwidthGuard(warm.context, {
        proxyLabel: null,
        context: "stockx-checkout-cdp",
      });
      const page =
        warm.context.pages().find((p) => !p.isClosed()) || (await warm.context.newPage());
      // ctx.close() from batch/finally must DISCONNECT only — never kill warm Chromium.
      patchContextCloseToDisconnect(warm.context, warm.browser);
      console.log(
        `[STOCKX-CHECKOUT] account=${account} via warm CDP ${warm.cdpUrl} (no VNC)`
      );
      return { ctx: warm.context, page, proxy: null, bandwidth };
    }
  }

  console.log(
    `[STOCKX-CHECKOUT] account=${account} profile=${files.profileDir}` +
      (proxy ? ` sticky proxy=${proxy.label}` : " cold")
  );

  // Cold launch on the same profile as warm-daemon → reclaim locks first.
  await killChromeForUserDataDir(files.profileDir).catch(() => undefined);
  for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    await fs.rm(path.join(files.profileDir, lockName), { force: true }).catch(() => undefined);
    await fs.rm(path.join(files.profileDir, "Default", lockName), { force: true }).catch(() => undefined);
  }

  try {
    const ctx = await chromium.launchPersistentContext(files.profileDir, {
      headless: false,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-blink-features=AutomationControlled",
      ],
      locale: "fr-CH",
      timezoneId: "Europe/Zurich",
      viewport: { width: 1440, height: 1100 },
      ...(proxy
        ? {
            proxy: {
              server: proxy.server,
              username: proxy.username,
              password: proxy.password,
            },
          }
        : {}),
    });
    // Block image/media/font + trackers, meter bytes, hard-cap runaway CF loops.
    const bandwidth = attachStockxBandwidthGuard(ctx, {
      proxyLabel: proxy?.label ?? null,
      context: "stockx-checkout",
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    return { ctx, page, proxy, bandwidth };
  } catch (e: any) {
    const msg = e?.message || String(e);
    throw new Error(
      `StockX browser launch failed (DISPLAY=${process.env.DISPLAY}, profile=${files.profileDir}): ${msg}. ` +
        "Warm CDP down and cold launch failed — check stockx-warm-daemon / Xvfb :99 (operator VNC is last resort)."
    );
  }
}

/** Make BrowserContext.close() disconnect CDP instead of shutting down warm Chromium. */
function patchContextCloseToDisconnect(ctx: BrowserContext, browser: Browser): void {
  const disconnect = async () => {
    await browser.close().catch(() => undefined);
  };
  (ctx as unknown as { close: () => Promise<void> }).close = disconnect;
}

function parseCheckoutTotals(text: string) {
  const subtotal = extractCheckoutSubtotalChf(text);
  const amounts = extractChfAmounts(text);
  const totalMatch =
    text.match(/Total(?:\s*Price)?\s+CHF\s*(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)/i) ||
    text.match(/Total(?:\s*Price)?\s+(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/i) ||
    text.match(/Total\s*à\s*payer\s+(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/i);
  const totalChf =
    moneyToNumber(totalMatch?.[1] ?? null) ?? subtotal ?? amounts[amounts.length - 1] ?? null;
  const itemMatch = text.match(/Prix d['’]achat\s+(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/i);
  const feeMatch = text.match(/Traitement[^\d]*(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/i);
  const shipMatch = text.match(/Livraison[^\d]*(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)\s*CHF/i);
  const etaMatch =
    text.match(/Recevez votre commande d['’]ici le\s*([^\n]+)/i) ||
    text.match(/Arriv(?:e|es|al)[^\n]{0,20}?([^\n]{3,40})/i);
  return {
    totalChf,
    itemChf: moneyToNumber(itemMatch?.[1] ?? null),
    feesChf: moneyToNumber(feeMatch?.[1] ?? null),
    shippingChf: moneyToNumber(shipMatch?.[1] ?? null),
    eta: etaMatch?.[1]?.trim() || null,
  };
}

export async function getStockxCheckoutState() {
  return readState();
}

/**
 * Opens the Shopify StockX profile, selects size, picks desired lane (from Shopify Express),
 * stops on "Passer commande" without clicking it.
 */
export async function previewStockxCheckout(options: {
  orderName: string;
  slug?: string | null;
  lineItemId?: string | null;
  maxAllInChf?: number;
  /** Force lane; default from Shopify Express detection. */
  desiredLane?: StockxDesiredLane | null;
}): Promise<StockxCheckoutPreview> {
  const maxAllInChf = Math.min(SHOPIFY_MAX_ALL_IN_CHF, Number(options.maxAllInChf ?? SHOPIFY_MAX_ALL_IN_CHF));
  const shopify = await loadShopifyLine(options.orderName, options.lineItemId, { strictLine: true });
  const shopifyExpress = detectShopifyExpress({
    deliveryMode: shopify.deliveryMode,
    deliveryModeLabel: shopify.deliveryModeLabel,
    shippingLineTitles: shopify.shippingLineTitles,
  });
  const desiredLane =
    options.desiredLane || desiredStockxLaneFromShopify(shopifyExpress);

  const slug = (options.slug || (await resolveSlugFromSku(shopify.sku)) || "").trim();
  if (!slug) throw new Error(`No StockX slug for SKU ${shopify.sku}`);

  const sizeNum = shopify.sizeEU.replace(/^EU\s*/i, "").trim();
  const sizeUS =
    convertEuToUs(shopify.sizeEU, {
      title: shopify.title,
      brand: inferBrandFromTitle(shopify.title),
      slug,
      assumeUsIfSmall: true,
    }) ?? (await sizeUsFromKickdb(slug, shopify.sizeEU).catch(() => null));
  const productUrl = buildStockxBuyUrl(slug, sizeUS);

  const previewId = `preview_${Date.now().toString(36)}`;
  const shotRel = `stockx-checkout-${previewId}.png`;
  const shotAbs = path.join(DATA_DIR, shotRel);

  const { ctx, page } = await launchStockxContext();

  try {
    await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(3500);
    await dismissNoise(page);
    const sized = await selectSizeEuOrUs(page, shopify.sizeEU, sizeUS);
    if (!sized.ok) throw new Error(`Size ${shopify.sizeEU} (US ${sizeUS || "?"}) not selectable`);
    await page.waitForTimeout(1200);
    await dismissNoise(page);
    if (!(await clickBuyNow(page))) throw new Error("Buy Now button not found");
    await page.waitForTimeout(4500);
    await dismissNoise(page);

    const selected = await selectAndVerifyStockxLane(page, {
      policy: "desired",
      desired: desiredLane,
      maxAllInChf,
    });
    const lanes = selected.lanes;
    const pickOk = selected.ok;
    const pickLane = selected.ok ? selected.lane : null;

    if (await clickReviewOrder(page)) {
      await page.waitForTimeout(4500);
    }

    const pay = page.getByRole("button", { name: /Passer commande|Place Order/i }).first();
    const payVisible = await pay.isVisible({ timeout: 8000 }).catch(() => false);
    const payText = payVisible
      ? ((await pay.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim()
      : null;

    const text = await page.locator("body").innerText().catch(() => "");
    const totals = parseCheckoutTotals(text);
    const totalChf =
      totals.totalChf ??
      (selected.ok ? selected.subtotalChf : null) ??
      (pickLane?.totalChf ?? null);

    await page.screenshot({ path: shotAbs, fullPage: true }).catch(() => undefined);
    let screenshotDataUrl: string | null = null;
    try {
      const buf = await fs.readFile(shotAbs);
      screenshotDataUrl = `data:image/png;base64,${buf.toString("base64")}`;
    } catch {
      screenshotDataUrl = null;
    }

    const preview: StockxCheckoutPreview = {
      previewId,
      createdAt: new Date().toISOString(),
      orderName: shopify.orderName,
      shopifyLineItemId: shopify.shopifyLineItemId,
      title: shopify.title,
      sku: shopify.sku,
      sizeEU: `EU ${sizeNum}`,
      sizeUS,
      saleChf: shopify.saleChf,
      slug,
      productUrl,
      buyUrl: page.url(),
      desiredLane,
      shopifyExpress,
      lane: pickOk && pickLane ? pickLane.label : "UNKNOWN",
      lanes,
      itemChf: totals.itemChf,
      feesChf: totals.feesChf,
      shippingChf: totals.shippingChf,
      totalChf,
      eta: totals.eta || (pickLane?.eta ?? null),
      payButton: payText,
      withinCap: totalChf != null && totalChf <= maxAllInChf,
      marginOk: marginOk(shopify.saleChf, totalChf),
      maxAllInChf,
      screenshotRel: shotRel,
      screenshotDataUrl,
      snippet: text.slice(0, 2500),
    };

    const state = await readState();
    state.preview = { ...preview, screenshotDataUrl: null };
    await writeState(state);
    return preview;
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

/**
 * Confirms a previous preview by re-opening the buy URL and clicking Place Order.
 * Requires exact total match + total <= cap. Re-selects desired lane (never Express unless preview was Express).
 */
export async function confirmStockxCheckout(options: {
  previewId: string;
  confirmTotalChf: number;
}): Promise<{
  ok: boolean;
  stockxOrderNumber: string | null;
  totalChf: number | null;
  error: string | null;
}> {
  const state = await readState();
  const preview = state.preview;
  if (!preview || preview.previewId !== options.previewId) {
    return { ok: false, stockxOrderNumber: null, totalChf: null, error: "Preview expired or unknown" };
  }
  if (preview.totalChf == null) {
    return { ok: false, stockxOrderNumber: null, totalChf: null, error: "Preview missing total" };
  }
  if (Math.abs(preview.totalChf - Number(options.confirmTotalChf)) > 0.011) {
    return {
      ok: false,
      stockxOrderNumber: null,
      totalChf: preview.totalChf,
      error: `Confirm total mismatch (preview ${preview.totalChf}, got ${options.confirmTotalChf})`,
    };
  }
  if (preview.totalChf > preview.maxAllInChf) {
    return {
      ok: false,
      stockxOrderNumber: null,
      totalChf: preview.totalChf,
      error: `Total ${preview.totalChf} CHF exceeds cap ${preview.maxAllInChf}`,
    };
  }
  if (!preview.buyUrl) {
    return { ok: false, stockxOrderNumber: null, totalChf: preview.totalChf, error: "Missing buy URL" };
  }

  const { ctx, page } = await launchStockxContext();
  let stockxOrderNumber: string | null = null;
  let error: string | null = null;

  try {
    await page.goto(preview.buyUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(4000);
    await dismissNoise(page);

    const selected = await selectAndVerifyStockxLane(page, {
      policy: "desired",
      desired: preview.desiredLane || "STANDARD",
      maxAllInChf: preview.maxAllInChf,
    });
    if (!selected.ok) {
      error = `Lane verify failed: ${selected.reason}${selected.detail ? ` (${selected.detail})` : ""}`;
    }

    if (!error && (await clickReviewOrder(page))) {
      await page.waitForTimeout(4000);
    }

    const text = await page.locator("body").innerText().catch(() => "");
    const liveTotal =
      parseCheckoutTotals(text).totalChf ??
      (selected.ok ? selected.subtotalChf : null);
    if (!error && (liveTotal == null || Math.abs(liveTotal - preview.totalChf) > 0.5)) {
      error = `Live total changed (preview ${preview.totalChf}, live ${liveTotal})`;
    } else if (!error) {
      if (!(await clickPlaceOrder(page))) {
        error = "Place Order button not found";
      } else {
        await page.waitForTimeout(8000);
        const after = `${page.url()}\n${await page.locator("body").innerText().catch(() => "")}`;
        const orderMatch =
          after.match(/\b(0[1-3]-[A-Z0-9]{8,})\b/) ||
          after.match(/numéro de commande[^\n]*([0-9A-Z-]{8,})/i);
        stockxOrderNumber = orderMatch?.[1] ?? null;
        if (!/merci|confirmation|order|commande|buying\/orders/i.test(after) && !stockxOrderNumber) {
          error = "Order click did not show a clear confirmation";
        }
      }
    }
  } catch (e: any) {
    error = e?.message || String(e);
  } finally {
    await ctx.close().catch(() => undefined);
  }

  const result = {
    ok: !error,
    stockxOrderNumber,
    totalChf: preview.totalChf,
    error,
  };
  state.lastConfirm = {
    at: new Date().toISOString(),
    orderName: preview.orderName,
    totalChf: preview.totalChf,
    stockxOrderNumber,
    ok: result.ok,
    error,
  };
  state.preview = null;
  await writeState(state);
  return result;
}

export type StockxAutoCheckoutResult = {
  kind: "easy_buy" | "needs_human" | "skipped";
  reason?: StockxNeedsHumanReason;
  detail?: string | null;
  stockxOrderNumber?: string | null;
  totalChf?: number | null;
  link?: { orderMatchId: string | null; metafieldsOk: boolean } | null;
  needsHuman?: StockxNeedsHumanPayload | null;
};

function needsHumanBase(
  shopify: ShopifyLineCtx,
  extras: Partial<StockxNeedsHumanPayload> & {
    reason: StockxNeedsHumanReason;
    desiredLane: StockxDesiredLane;
  }
): StockxNeedsHumanPayload {
  return {
    shopifyOrderName: shopify.orderName,
    shopifyOrderId: shopify.shopifyOrderId,
    shopifyLineItemId: shopify.shopifyLineItemId,
    title: shopify.title,
    sku: shopify.sku,
    saleChf: shopify.saleChf,
    slug: extras.slug ?? null,
    productUrl: extras.productUrl ?? null,
    buyUrl: extras.buyUrl ?? null,
    sizeEU: shopify.sizeEU,
    sizeUS: extras.sizeUS ?? null,
    desiredLane: extras.desiredLane,
    lanes: extras.lanes ?? [],
    recommended: extras.recommended ?? null,
    reason: extras.reason,
    detail: extras.detail ?? null,
    screenshotRel: extras.screenshotRel ?? null,
  };
}

/**
 * Easy path: Playwright buy + OrderMatch + metafields when rules clear.
 * Ambiguous / hard → needs_human payload (caller emails).
 *
 * A cancel re-buy (allowRebuyOfCancelled) runs under the shared per-line claim (lib/stockxBuyer/rebuyClaim.ts):
 * the ops cron, the stale sweep and the supervisor rebuy queue can never pay for the same line twice.
 */
export async function runStockxAutoCheckoutForOrder(
  options: Parameters<typeof runStockxAutoCheckoutForOrderCore>[0]
): Promise<StockxAutoCheckoutResult> {
  if (!options.allowRebuyOfCancelled || options.dryRun) return runStockxAutoCheckoutForOrderCore(options);
  return withRebuyClaim<StockxAutoCheckoutResult>(
    { orderName: options.orderName, lineItemId: options.lineItemId },
    () => runStockxAutoCheckoutForOrderCore(options),
    (detail) => ({ kind: "skipped", reason: "already_matched", detail })
  );
}

/** Core of runStockxAutoCheckoutForOrder (no claim). */
async function runStockxAutoCheckoutForOrderCore(options: {
  orderName: string;
  lineItemId?: string | null;
  slug?: string | null;
  maxAllInChf?: number;
  /** When true, do not click Place Order (dry run classification + preview). */
  dryRun?: boolean;
  /** Force StockX lane (Shopify batch = STANDARD). Default: from Shopify Express detect. */
  desiredLane?: StockxDesiredLane | null;
  /** Reuse an already-warm sticky browser (batch buy). Caller owns close. */
  reuse?: { ctx: BrowserContext; page: Page } | null;
  /** Skip hard PDP goto when reuse page is already on product. */
  skipGoto?: boolean;
  /** Override Shopify size when line load unavailable / plan size. */
  sizeEUOverride?: string | null;
  /**
   * Cancel→rebuy: allow Place Order when OrderMatch already has a StockX number
   * but status is CANCELLED/REFUNDED. Skips prebuy block for that dead buy.
   */
  allowRebuyOfCancelled?: boolean;
  /** Live pckt quote (CH/CHF lane totals) taken before the browser: page total must stay close to it. */
  liveQuote?: LiveQuoteHint | null;
}): Promise<StockxAutoCheckoutResult> {
  const maxAllInChf = Math.min(SHOPIFY_MAX_ALL_IN_CHF, Number(options.maxAllInChf ?? SHOPIFY_MAX_ALL_IN_CHF));
  let shopify: ShopifyLineCtx;
  try {
    shopify = await loadShopifyLine(options.orderName, options.lineItemId, { strictLine: true });
    if (options.sizeEUOverride) {
      shopify = { ...shopify, sizeEU: options.sizeEUOverride };
    }
  } catch (e: any) {
    return {
      kind: "needs_human",
      reason: "setup",
      detail: e?.message || String(e),
      needsHuman: {
        shopifyOrderName: options.orderName,
        shopifyOrderId: null,
        shopifyLineItemId: options.lineItemId ?? null,
        title: "",
        sku: "",
        saleChf: null,
        slug: null,
        productUrl: null,
        buyUrl: null,
        sizeEU: "?",
        sizeUS: null,
        desiredLane: "STANDARD",
        lanes: [],
        recommended: null,
        reason: "setup",
        detail: e?.message || String(e),
      },
    };
  }

  if (shopify.isStorePickup) {
    const nh = needsHumanBase(shopify, { reason: "pickup", desiredLane: "STANDARD" });
    return { kind: "skipped", reason: "pickup", needsHuman: nh };
  }
  if (shopify.physicalStockQty != null && shopify.physicalStockQty > 0) {
    const nh = needsHumanBase(shopify, { reason: "physical_stock", desiredLane: "STANDARD" });
    return { kind: "skipped", reason: "physical_stock", needsHuman: nh };
  }
  if (shopify.buyBlockReason) {
    const nh = needsHumanBase(shopify, { reason: "refunded", desiredLane: "STANDARD", detail: shopify.buyBlockReason });
    return { kind: "skipped", reason: "refunded", detail: shopify.buyBlockReason, needsHuman: nh };
  }

  {
    // Manual GOAT hold (e.g. #7707 Jordan 1 Swarovski): never buy on StockX, even with a slug.
    const hold = isClearlyNotStockxBuyable({ title: shopify.title, sku: shopify.sku });
    if (
      hold.notBuyable &&
      (String(hold.label ?? "").startsWith("goat_") || hold.label === "never_buy_stockx")
    ) {
      const nh = needsHumanBase(shopify, {
        reason: "non_stockx",
        desiredLane: "STANDARD",
        detail: hold.label ?? null,
      });
      return { kind: "skipped", reason: "non_stockx", detail: hold.label ?? null, needsHuman: nh };
    }
  }

  let rebuyOfCancelled = false;
  let rebuyOf: { stockxOrderNumber: string; purchasedAt: Date | null } | null = null;
  if (shopify.shopifyLineItemId) {
    const existing = await prisma.orderMatch.findUnique({
      where: { shopifyLineItemId: shopify.shopifyLineItemId },
      select: { id: true, stockxOrderNumber: true, stockxStatus: true, stockxPurchaseDate: true },
    });
    if (existing?.stockxOrderNumber) {
      const st = String(existing.stockxStatus ?? "").toUpperCase();
      const cancelled =
        st.includes("CANCEL") || st.includes("REFUND");
      if (options.allowRebuyOfCancelled && cancelled) {
        rebuyOfCancelled = true;
        rebuyOf = { stockxOrderNumber: existing.stockxOrderNumber, purchasedAt: existing.stockxPurchaseDate ?? null };
        console.log(
          `[STOCKX-AUTO] rebuy-of-cancelled allowed ${shopify.orderName} prev=${existing.stockxOrderNumber} status=${existing.stockxStatus}`
        );
      } else {
        const nh = needsHumanBase(shopify, {
          reason: "already_matched",
          desiredLane: "STANDARD",
          detail: existing.stockxOrderNumber,
        });
        return { kind: "skipped", reason: "already_matched", needsHuman: nh };
      }
    }
  }

  // Pre-buy dedupe: Gmail (StockX+GOAT) + both StockX account histories.
  // Clear unlinked STX match → link (no new purchase). GOAT-only → block.
  // Cancel→rebuy: the cancelled buy's own receipt/history row is filtered out (rebuyOf), so
  // only a purchase made AFTER the cancellation blocks: no double buy, no eternal block.
  // For a rebuy nothing is auto-linked over the cancelled match: a human confirms the link.
  if (
    shopify.shopifyLineItemId &&
    shopify.shopifyOrderId &&
    shopify.createdAt
  ) {
    const slugHint = (options.slug || (await resolveSlugFromSku(shopify.sku)) || "").trim();
    const prebuy = await runPrebuyDedupeCheck(
      {
        shopifyOrderName: shopify.orderName,
        shopifyOrderId: shopify.shopifyOrderId,
        shopifyLineItemId: shopify.shopifyLineItemId,
        shopifyCreatedAt: shopify.createdAt,
        title: shopify.title,
        sku: shopify.sku || null,
        sizeEU: shopify.sizeEU || sizeFromSku(shopify.sku),
        urlKeyHint: slugHint || null,
        customerEmail: shopify.customerEmail,
        customerFirstName: shopify.customerFirstName,
        customerLastName: shopify.customerLastName,
      },
      {
        linkIfClear: !rebuyOfCancelled,
        // IMAP app-password outage escape: STOCKX_PREBUY_SKIP_GMAIL=1
        skipGmail: prebuySkipGmailFromEnv(),
        rebuyOf,
      }
    );
    if (prebuyBlocksNewPurchase(prebuy)) {
      const reason: StockxNeedsHumanReason =
        prebuy.verdict === "ALREADY_MATCHED" ? "already_matched" : "prebuy_dedupe";
      const nh = needsHumanBase(shopify, {
        reason,
        desiredLane: "STANDARD",
        detail: `${prebuy.verdict}: ${prebuy.detail}`,
        slug: slugHint || null,
      });
      console.log(
        `[STOCKX-AUTO] prebuy block ${shopify.orderName}: ${prebuy.verdict} ${prebuy.detail}`
      );
      return {
        kind: prebuy.verdict === "ALREADY_MATCHED" || prebuy.linkedStockxOrderNumber
          ? "skipped"
          : "needs_human",
        reason,
        detail: prebuy.detail,
        stockxOrderNumber: prebuy.linkedStockxOrderNumber ?? null,
        needsHuman: nh,
      };
    }
  }

  const shopifyExpress = detectShopifyExpress({
    deliveryMode: shopify.deliveryMode,
    deliveryModeLabel: shopify.deliveryModeLabel,
    shippingLineTitles: shopify.shippingLineTitles,
  });
  const desiredLane =
    options.desiredLane || desiredStockxLaneFromShopify(shopifyExpress);

  const slug = (options.slug || (await resolveSlugFromSku(shopify.sku)) || "").trim();
  if (!slug) {
    // Warehouse merch / retail socks: no StockX listing → skip (no needs-human mail).
    // Sneakers / hobby boxes stay needs_human so ops can map the slug.
    const nonStx = isClearlyNotStockxBuyable({
      title: shopify.title,
      sku: shopify.sku,
    });
    if (nonStx.notBuyable) {
      const nh = needsHumanBase(shopify, {
        reason: "non_stockx",
        desiredLane,
        detail: nonStx.label ?? null,
      });
      return {
        kind: "skipped",
        reason: "non_stockx",
        detail: nonStx.label ?? null,
        needsHuman: nh,
      };
    }
    const nh = needsHumanBase(shopify, { reason: "slug", desiredLane });
    return { kind: "needs_human", reason: "slug", needsHuman: nh };
  }

  // EU size read on this product's own StockX chart first; the brand chart only for products
  // without EU labels. A size missing from the chart (kids "Y" sizes, wrong product) is never bought.
  const chart = isStockxOneSizeToken(shopify.sizeEU)
    ? ({ kind: "no_eu_chart" } as const)
    : await kickdbSizeVerdict(slug, shopify.sizeEU).catch(() => ({ kind: "no_eu_chart" }) as const);
  if (chart.kind === "no_match") {
    const nh = needsHumanBase(shopify, { reason: "size_us_map", desiredLane, slug, detail: chart.detail });
    return { kind: "needs_human", reason: "size_us_map", detail: chart.detail, needsHuman: nh };
  }
  const sizeUS =
    chart.kind === "exact"
      ? chart.us
      : convertEuToUs(shopify.sizeEU, {
          title: shopify.title,
          brand: inferBrandFromTitle(shopify.title),
          slug,
          assumeUsIfSmall: true,
        }) ?? (await sizeUsFromKickdb(slug, shopify.sizeEU).catch(() => null));
  const productUrl = buildStockxBuyUrl(slug, sizeUS);

  let ctx: BrowserContext | null = null;
  let ownsContext = false;
  let appliedPromo: string | null = null;
  try {
    let page: Page;
    if (options.reuse?.page) {
      ctx = options.reuse.ctx;
      page = options.reuse.page;
    } else {
      const launched = await launchStockxContext({
        useStickyProxy: stockxBrowserProxyMode() === "always",
      });
      ctx = launched.ctx;
      page = launched.page;
      ownsContext = true;
    }

    const fail = async (
      reason: StockxNeedsHumanReason,
      extras: Partial<StockxNeedsHumanPayload> & { detail?: string | null }
    ): Promise<StockxAutoCheckoutResult> => {
      const shot = await captureAutoScreenshot(
        page,
        `${shopify.orderName}-${reason}`
      );
      const nh = needsHumanBase(shopify, {
        reason,
        desiredLane,
        slug,
        productUrl,
        sizeUS,
        buyUrl: page.url(),
        screenshotRel: shot,
        ...extras,
      });
      return { kind: "needs_human", reason, detail: extras.detail, needsHuman: nh };
    };

    if (!options.skipGoto) {
      await page.goto(productUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(3500);
    } else {
      await page.waitForTimeout(800);
      // Batch nav (softNavToPdp) lands on the PDP WITHOUT a ?size deep-link. For apparel
      // letter sizes (S/M/L…) the on-page grid is flaky, so apply the ?size=S deep-link
      // here — selectSizeEuOrUs then hits its urlSized fast-path instead of clicking tiles.
      const letter = apparelLetterSize(sizeUS) ?? apparelLetterSize(shopify.sizeEU);
      if (letter && !new RegExp(`[?&]size=${letter}\\b`, "i").test(page.url())) {
        await page
          .goto(buildStockxBuyUrl(slug, letter), {
            waitUntil: "domcontentloaded",
            timeout: 45_000,
          })
          .catch(() => undefined);
        await page.waitForTimeout(2500);
      }
    }
    await dismissNoise(page);

    let sized = await selectSizeEuOrUs(page, shopify.sizeEU, sizeUS);
    // Picker click failed but we know the US size: use the proven checkout deep-link
    // (/buy/<slug>?size=US, same as the Galaxus path). No size/lanes there = fails below, never a wrong buy.
    let viaDeepLink = false;
    if (!sized.ok && sizeUS) {
      const tiles = await page
        .evaluate(() => {
          const out: string[] = [];
          for (const n of Array.from(document.querySelectorAll("button,li,div[role=button],div[role=option]"))) {
            const t = (n.textContent || "").replace(/\s+/g, " ").trim();
            if (t && t.length <= 24) out.push(t);
          }
          return Array.from(new Set(out)).slice(0, 40).join(" | ");
        })
        .catch(() => "");
      console.warn(`[STOCKX-SIZE] picker miss ${shopify.orderName} eu=${shopify.sizeEU} us=${sizeUS} url=${page.url()} tiles=${tiles}`);
      await page
        .goto(buildStockxCheckoutBuyUrl(slug, sizeUS), { waitUntil: "domcontentloaded", timeout: 45_000 })
        .catch(() => undefined);
      await page.waitForTimeout(3500);
      await dismissNoise(page);
      // The /buy page may show the size picker (tabs US W / US M / EU…, tiles "EU 38 · 279 CHF")
      // when the ?size token is not accepted. Click the exact EU tile: no translation needed.
      let tileClicked = false;
      {
        const euLabel = shopify.sizeEU.replace(/^EU\s*/i, "").trim().replace(/,/g, ".");
        const pickerBody = await page.locator("body").innerText().catch(() => "");
        if (euLabel && /S[ée]lectionnez|Select\s+(?:a\s+)?size/i.test(pickerBody)) {
          const tile = page.getByText(new RegExp(`^\\s*EU\\s*${euLabel.replace(/\./g, "\\.")}\\s*$`)).first();
          if (await tile.isVisible({ timeout: 2500 }).catch(() => false)) {
            await tile.click({ timeout: 5000 }).catch(() => undefined);
            tileClicked = true;
            console.warn(`[STOCKX-SIZE] clicked EU ${euLabel} tile on /buy picker ${shopify.orderName}`);
            await page.waitForTimeout(3000);
            await dismissNoise(page);
          }
        }
      }
      const body = await page.locator("body").innerText().catch(() => "");
      if (/\/buy\//i.test(page.url()) && !/(?:Taille|Size)\s*[:：]?\s*(?:Tout|All)\b/i.test(body)) {
        sized = { ok: true, used: tileClicked ? "EU" : "US" };
        // After an EU tile click the page is the PDP (Acheter maintenant / Fixez votre prix),
        // not the checkout: let the normal Buy Now click run.
        viaDeepLink = !tileClicked;
        console.warn(`[STOCKX-SIZE] deep-link fallback ${shopify.orderName} us=${sizeUS}`);
      }
    }
    if (!sized.ok) {
      // A page that never loaded has no size picker: retry on a new session, not a size review.
      const loadedChars = (await page.locator("body").innerText().catch(() => "")).trim().length;
      if (/^chrome-error:|^about:blank/i.test(page.url()) || loadedChars < 300) {
        return fail("proxy_blank", {
          buyUrl: productUrl,
          detail: `page not loaded at size step (${page.url().slice(0, 60)}, bodyChars=${loadedChars})`,
        });
      }
      return fail("size_us_map", {
        buyUrl: productUrl,
        detail: sizeUS ? `EU+US select failed (US ${sizeUS})` : "EU select failed + no US map",
      });
    }

    if (!viaDeepLink) {
      await page.waitForTimeout(1000);
      if (!(await clickBuyNow(page))) {
        return fail("bot_fail", { detail: "Buy Now not found" });
      }
    }
    await page.waitForTimeout(4500);
    await dismissNoise(page);
    // xpress-ship=true defaults Express radio — strip + reload so STANDARD selectable.
    try {
      const u = page.url();
      if (/xpress-ship=true/i.test(u)) {
        const cleaned = u
          .replace(/([?&])xpress-ship=true&?/i, "$1")
          .replace(/[?&]$/, "")
          .replace(/\?&/, "?");
        if (cleaned !== u) {
          await page.goto(cleaned, { waitUntil: "domcontentloaded", timeout: 45000 });
          await page.waitForTimeout(2500);
          await dismissNoise(page);
        }
      }
    } catch {
      /* keep going */
    }

    const wrongSize = await wrongSizeOnBuyPage(page, shopify.sizeEU);
    if (wrongSize) return fail("size_us_map", { buyUrl: page.url(), detail: wrongSize });

    const selected = await selectAndVerifyStockxLane(page, {
      policy: "desired",
      desired: desiredLane,
      maxAllInChf,
    });
    const lanes = selected.lanes;
    if (!selected.ok) {
      const cheapest =
        [...lanes].sort((a, b) => a.totalChf - b.totalChf)[0] ?? null;
      const reason = (
        ["oos", "oos_no_ask", "express_only", "multi_price", "wrong_lane_only", "cap", "express_unparsed", "price_moved", "bot_fail", "proxy_blank"] as const
      ).includes(selected.reason as any)
        ? (selected.reason as StockxNeedsHumanReason)
        : "bot_fail";
      return fail(reason, {
        lanes,
        recommended: cheapest,
        detail: selected.detail ?? selected.reason,
      });
    }
    const pick = { ok: true as const, lane: selected.lane };

    if (!(await clickReviewOrder(page))) {
      const offerPage = lastReviewDiag.startsWith("offer_page");
      return fail(offerPage ? "oos_no_ask" : "bot_fail", {
        lanes,
        recommended: pick.lane,
        detail: `Review/confirm button missing | ${lastReviewDiag}`.slice(0, 400),
      });
    }
    await page.waitForTimeout(4500);
    await waitForReviewStep(page);

    const text = await page.locator("body").innerText().catch(() => "");
    const totals = parseCheckoutTotals(text);
    // Pre-pay LIVE total only — never OCR confirm screen for cost.
    let totalChf = totals.totalChf ?? selected.subtotalChf;

    if (totalChf == null || totalChf > maxAllInChf) {
      return fail("cap", {
        lanes,
        recommended: pick.lane,
        detail: `total ${totalChf}`,
      });
    }

    if (laneTotalMoved(pick.lane.totalChf, totalChf, options.liveQuote, pick.lane.label)) {
      return fail("price_moved", {
        lanes,
        recommended: pick.lane,
        detail: `lane ${pick.lane.totalChf} → total ${totalChf}`,
      });
    }

    // Page total vs the live pckt quote taken minutes ago: a big gap means a lane-card
    // misparse or a market jump. Never pay a number the live market does not corroborate.
    const drift = liveQuoteDrift(options.liveQuote, pick.lane.label, totalChf);
    if (drift && !drift.ok) {
      return fail("price_moved", {
        lanes,
        recommended: pick.lane,
        detail: `live quote mismatch — ${drift.detail}`,
      });
    }
    if (drift) console.log(`[STOCKX-CHECKOUT] live quote ok — ${drift.detail}`);

    // Last gate before Place Order: block an Express total only when we actually PICKED a
    // STANDARD lane (click didn't stick → stuck-Express protection). A deliberate upgrade
    // or a single-Xpress-only page legitimately has an Express total, so key on the chosen
    // lane, not the customer's original desire (margin/cap already gated above/below).
    if (
      pick.lane.label === "STANDARD" &&
      liveSubtotalLooksLikeExpress(totalChf, lanes, "STANDARD")
    ) {
      return fail("price_moved", {
        lanes,
        recommended: pick.lane,
        detail: `Place Order blocked — live total ${totalChf} matches Express (picked STANDARD ${pick.lane.totalChf})`,
      });
    }

    if (!options.dryRun && totalChf != null) {
      const promo = await applyOneStockxPromo(page, promoAccountForShopifyCheckout(), totalChf);
      if (promo.appliedCode) {
        appliedPromo = promo.appliedCode;
        if (promo.totalChf != null) totalChf = promo.totalChf;
      }
    }

    if (!marginOk(shopify.saleChf, totalChf)) {
      return fail("margin", {
        lanes,
        recommended: pick.lane,
        detail: `sale ${shopify.saleChf} vs total ${totalChf}`,
      });
    }

    // "Passer la commande" is a different button from "Passer commande".
    // The promo step can leave the button on a spinner for a few seconds.
    if (!(await waitForReviewStep(page))) {
      return fail("bot_fail", {
        lanes,
        recommended: pick.lane,
        detail: "Place Order missing",
      });
    }

    if (options.dryRun) {
      const shot = await captureAutoScreenshot(page, `${shopify.orderName}-dryrun`);
      return {
        kind: "easy_buy",
        totalChf,
        detail: shot
          ? `dry_run — would pay (shot .data/${shot})`
          : "dry_run — would pay",
        needsHuman: null,
      };
    }

    // Card already rejected on this review page (banner from a previous click): do not click again.
    {
      const preBody = await page.locator("body").innerText().catch(() => "");
      if (isCardDeclined(preBody, page.url())) {
        return fail(CARD_DECLINED_REASON, {
          lanes,
          recommended: pick.lane,
          detail: `card declined before Place Order: ${extractPaymentSnippet(preBody, 200)}`,
        });
      }
    }

    // Refund or cancel can land while checkout is open (#7969, 2026-01-02).
    try {
      const fresh = await loadShopifyLine(shopify.orderName, shopify.shopifyLineItemId, { strictLine: true });
      if (fresh.buyBlockReason) {
        const nh = needsHumanBase(fresh, { reason: "refunded", desiredLane: "STANDARD", detail: fresh.buyBlockReason });
        return { kind: "skipped", reason: "refunded", detail: fresh.buyBlockReason, needsHuman: nh };
      }
    } catch (e: any) {
      return fail("setup", {
        lanes,
        recommended: pick.lane,
        detail: `Shopify recheck before Place Order failed: ${e?.message || e}`,
      });
    }

    shopifyPlaceOrderClicks.set(shopify.orderName, Date.now());
    if (!(await clickPlaceOrder(page))) {
      shopifyPlaceOrderClicks.delete(shopify.orderName);
      return fail("bot_fail", {
        lanes,
        recommended: pick.lane,
        detail: "Place Order click failed",
      });
    }
    await page.waitForTimeout(8000);
    const afterBody = await page.locator("body").innerText().catch(() => "");
    const after = `${page.url()}\n${afterBody}`;
    const orderMatch =
      after.match(/\b(0[1-3]-[A-Z0-9]{8,})\b/) ||
      after.match(/numéro de commande[^\n]*([0-9A-Z-]{8,})/i);
    let stockxOrderNumber = orderMatch?.[1] ?? null;
    let shopifyClickSnippet = "";
    let shopifyClickRefused = false;
    if (!stockxOrderNumber) {
      shopifyClickSnippet = extractPaymentSnippet(afterBody, 400);
      shopifyClickRefused = isPaymentRefused(afterBody, page.url());
      const clickShot = await captureAutoScreenshot(page, `shopify-${shopify.orderName}-postclick`).catch(() => null);
      console.warn(
        `[STOCKX-CHECKOUT] post-click (no order # yet) url=${page.url().replace(/^https?:\/\/[^/]+/, "").slice(0, 120)} shot=${clickShot ?? "-"} refused=${shopifyClickRefused} body="${shopifyClickSnippet}"`
      );
    }
    if (!stockxOrderNumber) {
      // Auto-resolve "paid but confirmation spinner hung": payment went through but the
      // order number never rendered. Force-refresh the buying API and match this exact
      // line (product+size, unlinked) via the same prebuy-dedupe matcher. A single
      // unambiguous fresh match → use it; otherwise fall through to human.
      try {
        const hits = await findUnlinkedStockxMatches(
          {
            shopifyOrderName: shopify.orderName,
            shopifyOrderId: shopify.shopifyOrderId ?? "",
            shopifyLineItemId: shopify.shopifyLineItemId ?? "",
            shopifyCreatedAt: shopify.createdAt ?? new Date().toISOString(),
            title: shopify.title,
            sku: shopify.sku ?? null,
            sizeEU: shopify.sizeEU ?? null,
          },
          { forceRefresh: true }
        );
        const sorted = [...hits].sort((a, b) => {
          const ta = a.purchaseDate ? Date.parse(a.purchaseDate) : 0;
          const tb = b.purchaseDate ? Date.parse(b.purchaseDate) : 0;
          return tb - ta;
        });
        if (sorted.length === 1 && sorted[0]?.orderNumber) {
          stockxOrderNumber = sorted[0].orderNumber;
          console.warn(
            `[STOCKX-CHECKOUT] bot_fail auto-resolved via buying API → ${stockxOrderNumber}`
          );
        } else if (sorted.length > 1) {
          console.warn(
            `[STOCKX-CHECKOUT] bot_fail: ${sorted.length} unlinked candidates (${sorted
              .map((h) => h.orderNumber)
              .join(",")}) — ambiguous, needs human`
          );
        }
      } catch (e: any) {
        console.warn(
          `[STOCKX-CHECKOUT] bot_fail auto-resolve failed: ${e?.message || e}`
        );
      }
    }
    if (stockxOrderNumber && appliedPromo) {
      await markPromoUsed(appliedPromo).catch((error: unknown) => {
        console.warn(`[STOCKX-PROMO] mark used failed: ${(error as Error)?.message || error}`);
      });
      appliedPromo = null;
    }
    if (!stockxOrderNumber) {
      if (isCardDeclined(shopifyClickSnippet, page.url())) {
        return fail(CARD_DECLINED_REASON, {
          lanes,
          recommended: pick.lane,
          detail: `card declined after Place Order (no charge): ${shopifyClickSnippet.slice(0, 220)}`,
        });
      }
      if (shopifyClickRefused) {
        return fail("bot_fail", {
          lanes,
          recommended: pick.lane,
          detail: `${PAYMENT_NOT_COMPLETED_PREFIX} (no charge): ${shopifyClickSnippet.slice(0, 200)}`,
        });
      }
      if (reviewPageStillOpen(page.url(), afterBody)) {
        return fail("bot_fail", {
          lanes,
          recommended: pick.lane,
          detail: "Place Order click stayed on the review page (Passer commande still visible, no charge)",
        });
      }
      return fail("bot_fail", {
        lanes,
        recommended: pick.lane,
        detail: `Paid but no StockX order number parsed (buying API had no single match) — check VNC / account | body="${shopifyClickSnippet.slice(0, 160).replace(/"/g, "'")}"`,
      });
    }

    // 01- = Express, 03- = Standard. An Express number on a picked STANDARD lane is still a paid
    // order: link it like any buy, never retry (2026-12-10: retrying bought one pair eight times).
    if (pick.lane.label === "STANDARD" && stockxOrderNumber.startsWith("01-")) {
      console.warn(`[STOCKX-CHECKOUT] Express order ${stockxOrderNumber} on picked STANDARD lane, linked as bought`);
    }

    const checkoutType = stockxOrderNumber.startsWith("01-")
      ? "EXPRESS"
      : stockxOrderNumber.startsWith("03-")
        ? "STANDARD"
        : desiredLane;

    let link: {
      orderMatchId: string | null;
      metafieldsOk: boolean;
      enrichOk?: boolean;
    } | null = null;
    if (shopify.shopifyOrderId && shopify.shopifyLineItemId) {
      const linked = await linkStockxBuyToShopify({
        shopifyOrderId: shopify.shopifyOrderId,
        shopifyOrderName: shopify.orderName,
        shopifyLineItemId: shopify.shopifyLineItemId,
        shopifyCreatedAt: shopify.createdAt,
        shopifyProductTitle: shopify.title,
        shopifySku: shopify.sku,
        shopifySizeEU: shopify.sizeEU,
        shopifyTotalPrice: shopify.saleChf ?? 0,
        shopifyCustomerEmail: shopify.customerEmail,
        shopifyCustomerFirstName: shopify.customerFirstName,
        shopifyCustomerLastName: shopify.customerLastName,
        shopifyLineItemImageUrl: shopify.lineItemImageUrl,
        stockxOrderNumber,
        stockxProductName: shopify.title,
        stockxSizeEU: shopify.sizeEU,
        stockxSkuKey: shopify.sku,
        supplierCost: totalChf,
        desiredLane,
        stockxCheckoutType: checkoutType,
        estimatedDelivery: totals.eta,
      });
      link = {
        orderMatchId: linked.orderMatchId,
        metafieldsOk: linked.metafieldsOk,
        enrichOk: linked.enrichOk,
      };
    }

    return {
      kind: "easy_buy",
      stockxOrderNumber,
      totalChf,
      link,
      needsHuman: null,
    };
  } catch (e: any) {
    const nh = needsHumanBase(shopify, {
      reason: "bot_fail",
      desiredLane,
      slug,
      productUrl,
      sizeUS,
      detail: e?.message || String(e),
    });
    return { kind: "needs_human", reason: "bot_fail", detail: e?.message, needsHuman: nh };
  } finally {
    if (appliedPromo) await releasePromoHold(appliedPromo).catch(() => undefined);
    if (ownsContext) await ctx?.close().catch(() => undefined);
  }
}

export type GalaxusAutoCheckoutResult = {
  kind: "easy_buy" | "needs_human" | "skipped";
  reason?: string;
  detail?: string | null;
  stockxOrderNumber?: string | null;
  totalChf?: number | null;
  lane?: StockxLaneLabel | StockxDesiredLane;
  pickReason?: string | null;
  link?: { matchId: string | null; unitLinkStatus: string | null } | null;
};

/**
 * Galaxus → StockX Place Order. Lane = galaxus_express_first HARD RULE
 * (EXPRESS default; STANDARD only when ~50% cheaper). NOT Shopify Express detection.
 */
export async function runStockxAutoCheckoutForGalaxusLine(options: {
  candidate: GalaxusBuyCandidate;
  maxAllInChf?: number;
  dryRun?: boolean;
  reuse?: { ctx: BrowserContext; page: Page };
  skipGoto?: boolean;
  minMargin?: number;
  /** Express if margin >= 0, else Standard / Express if loss <= MAX_LOSS_PCT (default 10 %). Ignores minMargin. */
  noLoss?: boolean;
  /**
   * Per-line all-in ceiling. Ignores the global loss %. Above this, the buy stops
   * and the live total is reported. Does not change the rule for other lines.
   */
  lineCapChf?: number;
  /** Which unit of a qty>1 line (0-based). Default 0. */
  unitIndex?: number;
  /** Live pckt quote (CH/CHF lane totals) taken before the browser: page total must stay close to it. */
  liveQuote?: LiveQuoteHint | null;
}): Promise<GalaxusAutoCheckoutResult> {
  const c = options.candidate;
  // High-ticket lines (sell > cap, e.g. LEGO 968 CHF): the flat 400 cap blocked every lane.
  // noLoss buys keep the 10 % loss guard, so the cap scales to sell × (1 + MAX_LOSS_PCT).
  const lineCapChf = Number(options.lineCapChf);
  const hasLineCap = Number.isFinite(lineCapChf) && lineCapChf > 0;
  const sellBasedCap =
    options.noLoss && Number.isFinite(c.sellChf) && c.sellChf > 0
      ? Math.ceil(c.sellChf * (1 + MAX_LOSS_PCT))
      : 0;
  const maxAllInChf = hasLineCap
    ? lineCapChf
    : Math.min(
        Math.max(MAX_ALL_IN_CHF, sellBasedCap),
        Number(options.maxAllInChf ?? Math.max(MAX_ALL_IN_CHF, sellBasedCap))
      );
  const dryRun = Boolean(options.dryRun);
  const minMargin = options.minMargin ?? GALAXUS_CSAT_MIN_MARGIN;

  // Prebuy: already linked on this Galaxus line → never double-buy.
  const unitIndex = Math.max(0, Number(options.unitIndex ?? 0) || 0);
  const existing = await (prisma as any).galaxusStockxMatch.findFirst({
    where: {
      galaxusOrderLineId: c.lineId,
      unitIndex,
      stockxOrderNumber: { not: "" },
    },
    select: { stockxOrderNumber: true, stockxStatus: true },
  });
  if (existing && linkedBuyBlocksNewPurchase(existing)) {
    return {
      kind: "skipped",
      reason: "already_matched",
      detail: `already linked ${existing.stockxOrderNumber} (${existing.stockxStatus ?? "active"})`,
      stockxOrderNumber: existing.stockxOrderNumber,
    };
  }
  if (existing?.stockxOrderNumber) {
    console.log(
      `[STOCKX-AUTO] galaxus rebuy after ${existing.stockxStatus} ${c.galaxusOrderId ?? ""} prev=${existing.stockxOrderNumber}`
    );
  }

  const sizeUS =
    stockxSizeQueryFromKickdbLabel(c.sizeUsLabel) ??
    preferPlainKickdbUsOverYouth(
      c.sizeUsLabel,
      convertEuToUs(c.sizeEU, {
        title: c.productName,
        brand: inferBrandFromTitle(c.productName),
        slug: c.slug,
      })
    );
  // Hard checkout deep-link — same path every time (lane pick + Place Order).
  const checkoutUrl = buildStockxCheckoutBuyUrl(c.slug, stockxCheckoutSizeToken(sizeUS, c.sizeEU));

  let ctx: BrowserContext | null = null;
  let ownsContext = false;
  let appliedPromo: string | null = null;
  try {
    let page: Page;
    if (options.reuse?.page) {
      ctx = options.reuse.ctx;
      page = options.reuse.page;
    } else {
      const launched = await launchStockxContext({
        account: "galaxus",
        useStickyProxy: stockxBrowserProxyMode() === "always",
      });
      ctx = launched.ctx;
      page = launched.page;
      ownsContext = true;
    }

    if (!options.skipGoto) {
      await page.goto(checkoutUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(3500);
    } else {
      await page.waitForTimeout(800);
    }
    await dismissNoise(page);

    // Already on /buy/?size= (batch softNav or goto above) → skip PDP size + Buy Now.
    const onCheckout =
      /\/buy\//i.test(page.url()) ||
      (await page
        .getByRole("button", { name: /Passer commande|Place Order|Review|Confirmer/i })
        .first()
        .isVisible({ timeout: 2500 })
        .catch(() => false));
    if (!onCheckout) {
      const sized = await selectSizeEuOrUs(page, c.sizeEU, sizeUS);
      if (!sized.ok) {
        const loadedChars = (await page.locator("body").innerText().catch(() => "")).trim().length;
        if (/^chrome-error:|^about:blank/i.test(page.url()) || loadedChars < 300) {
          return {
            kind: "needs_human",
            reason: "proxy_blank",
            detail: `page not loaded at size step (${page.url().slice(0, 60)}, bodyChars=${loadedChars})`,
          };
        }
        return {
          kind: "needs_human",
          reason: "size_us_map",
          detail: sizeUS ? `EU+US select failed (US ${sizeUS})` : "EU select failed + no US map",
        };
      }
      await page.waitForTimeout(1000);
      if (!(await clickBuyNow(page))) {
        return { kind: "needs_human", reason: "bot_fail", detail: "Buy Now not found" };
      }
      await page.waitForTimeout(4500);
      await dismissNoise(page);
    }

    // Size picker instead of checkout (?size= token not recognised) → click the EU tile.
    await resolveBuyPageSizeGrid(page, c.sizeEU, sizeUS);

    // Strip xpress-ship default so STANDARD remains selectable when HARD RULE picks it.
    try {
      const u = page.url();
      if (/xpress-ship=true/i.test(u)) {
        const cleaned = u
          .replace(/([?&])xpress-ship=true&?/i, "$1")
          .replace(/[?&]$/, "")
          .replace(/\?&/, "?");
        if (cleaned !== u) {
          await page.goto(cleaned, { waitUntil: "domcontentloaded", timeout: 45000 });
          await page.waitForTimeout(2500);
          await dismissNoise(page);
        }
      }
    } catch {
      /* keep going */
    }

    const wrongSize = await wrongSizeOnBuyPage(page, c.sizeEU);
    if (wrongSize) return { kind: "needs_human", reason: "size_us_map", detail: wrongSize };

    const selected = await selectAndVerifyStockxLane(
      page,
      options.noLoss
        ? { policy: "galaxus_noloss", sellChf: c.sellChf, maxAllInChf, ignoreMargin: hasLineCap }
        : { policy: "galaxus_express_first", maxAllInChf }
    );
    if (!selected.ok) {
      return {
        kind: "needs_human",
        reason: selected.reason,
        detail: selected.detail ?? selected.reason,
        lane: selected.lanes[0]?.label,
      };
    }

    if (!(await clickReviewOrder(page))) {
      return {
        kind: "needs_human",
        reason: lastReviewDiag.startsWith("offer_page") ? "oos_no_ask" : "bot_fail",
        detail: `Review/confirm button missing | ${lastReviewDiag}`.slice(0, 400),
        lane: selected.lane.label,
        pickReason: selected.pickReason,
      };
    }
    await page.waitForTimeout(4500);
    await waitForReviewStep(page);

    const text = await page.locator("body").innerText().catch(() => "");
    const totals = parseCheckoutTotals(text);
    let totalChf = totals.totalChf ?? selected.subtotalChf;

    if (totalChf == null || totalChf > maxAllInChf) {
      return {
        kind: "needs_human",
        reason: "cap",
        detail: `total ${totalChf}`,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
      };
    }
    if (laneTotalMoved(selected.lane.totalChf, totalChf, options.liveQuote, selected.lane.label)) {
      return {
        kind: "needs_human",
        reason: "price_moved",
        detail: `lane ${selected.lane.totalChf} → total ${totalChf}`,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
      };
    }
    const liveDrift = liveQuoteDrift(options.liveQuote, selected.lane.label, totalChf);
    if (liveDrift && !liveDrift.ok) {
      return {
        kind: "needs_human",
        reason: "price_moved",
        detail: `live quote mismatch — ${liveDrift.detail}`,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
      };
    }
    if (liveDrift) console.log(`[STOCKX-CHECKOUT] live quote ok — ${liveDrift.detail}`);

    if (!dryRun && totalChf != null) {
      const promo = await applyOneStockxPromo(page, "galaxus", totalChf);
      if (promo.appliedCode) {
        appliedPromo = promo.appliedCode;
        if (promo.totalChf != null) totalChf = promo.totalChf;
      }
    }

    const m = laneMarginPct(c.sellChf, totalChf);
    // noLoss: lane picker (chooseLane) already prefers Express >= 0, else cheapest lane within
    // MAX_LOSS_PCT. Final guard must use the same limit (was hard-coded 0 / -5 %, which
    // rejected valid -5..-10 % buys with a misleading "floor 5%" message).
    const marginFloor = options.noLoss ? -MAX_LOSS_PCT : minMargin;
    if (!hasLineCap && (options.noLoss ? m < marginFloor - 1e-9 : !(m > minMargin))) {
      return {
        kind: "needs_human",
        reason: "margin",
        detail: `sell ${c.sellChf} vs total ${totalChf} margin ${(m * 100).toFixed(1)}% (floor ${(marginFloor * 100).toFixed(0)}%)`,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
        totalChf,
      };
    }

    if (!dryRun) {
      const preBody = await page.locator("body").innerText().catch(() => "");
      if (isCardDeclined(preBody, page.url())) {
        return {
          kind: "needs_human",
          reason: CARD_DECLINED_REASON,
          detail: `card declined before Place Order: ${extractPaymentSnippet(preBody, 200)}`,
          lane: selected.lane.label,
          pickReason: selected.pickReason,
          totalChf,
        };
      }
    }

    // The promo step can leave the button on a spinner for a few seconds.
    if (!(await waitForReviewStep(page)) || !(await clickPlaceOrder(page, { dry: dryRun }))) {
      return {
        kind: "needs_human",
        reason: "bot_fail",
        detail: "Place Order missing",
        lane: selected.lane.label,
        pickReason: selected.pickReason,
      };
    }

    if (dryRun) {
      const shot = await captureAutoScreenshot(page, `galaxus-${c.galaxusOrderId}-dryrun`);
      return {
        kind: "easy_buy",
        totalChf,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
        detail: shot ? `dry_run — would pay (shot .data/${shot})` : "dry_run — would pay",
      };
    }

    await page.waitForTimeout(8000);
    const afterBody = await page.locator("body").innerText().catch(() => "");
    const after = `${page.url()}\n${afterBody}`;
    const orderMatch =
      after.match(/\b(0[1-3]-[A-Z0-9]{8,})\b/) ||
      after.match(/numéro de commande[^\n]*([0-9A-Z-]{8,})/i);
    let stockxOrderNumber = orderMatch?.[1] ?? null;

    // Capture what the checkout page said RIGHT AFTER the click, before any navigation
    // to /buying/orders (that overwrites the evidence).
    let clickSnippet = "";
    let clickUrl = "";
    let clickRefused = false;
    if (!stockxOrderNumber) {
      clickSnippet = extractPaymentSnippet(afterBody, 400);
      clickUrl = page.url().replace(/^https?:\/\/[^/]+/, "").slice(0, 120);
      clickRefused = isPaymentRefused(afterBody, page.url());
      const clickShot = await captureAutoScreenshot(page, `galaxus-${c.galaxusOrderId}-postclick`).catch(() => null);
      console.warn(
        `[STOCKX-CHECKOUT][GALAXUS] post-click (no order # yet) url=${clickUrl} shot=${clickShot ?? "-"} refused=${clickRefused} body="${clickSnippet}"`
      );
    }

    // Confirmation spinner often hangs with no order # — scrape /buying/orders
    // in the same session (newest-first) and match size + title (+ optional CHF).
    if (!stockxOrderNumber) {
      try {
        await page.goto("https://stockx.com/buying/orders", {
          waitUntil: "domcontentloaded",
          timeout: 45_000,
        });
        await page.waitForTimeout(5000);
        const buyBody = (await page.locator("body").innerText().catch(() => "")) || "";
        const hit = recoverStockxOrderNumberFromBuyingListText(buyBody, {
          sizeEU: c.sizeEU,
          productName: c.productName,
          totalChf,
          totalToleranceChf: 3,
        });
        if (hit?.orderNumber) {
          stockxOrderNumber = hit.orderNumber;
          console.warn(
            `[STOCKX-CHECKOUT][GALAXUS] recovered order # via buying list → ${stockxOrderNumber} (score=${hit.score})`
          );
        }
      } catch (e: any) {
        console.warn(
          `[STOCKX-CHECKOUT][GALAXUS] buying-list recover failed: ${e?.message || e}`
        );
      }
    }

    if (stockxOrderNumber && appliedPromo) {
      await markPromoUsed(appliedPromo).catch((error: unknown) => {
        console.warn(`[STOCKX-PROMO] mark used failed: ${(error as Error)?.message || error}`);
      });
      appliedPromo = null;
    }

    if (!stockxOrderNumber) {
      // Evidence = the checkout page right after the click (captured above), not the
      // orders list we navigated to for recovery.
      const url = clickUrl;
      const snippet = clickSnippet.replace(/"/g, "'");
      const refused = clickRefused;
      if (isCardDeclined(clickSnippet, clickUrl)) {
        return {
          kind: "needs_human",
          reason: CARD_DECLINED_REASON,
          detail: `card declined after Place Order (no charge): ${snippet.slice(0, 220)}`,
          lane: selected.lane.label,
          pickReason: selected.pickReason,
          totalChf,
        };
      }
      if (refused) {
        return {
          kind: "needs_human",
          reason: "bot_fail",
          detail: `${PAYMENT_NOT_COMPLETED_PREFIX} (no charge): ${snippet.slice(0, 200)}`,
          lane: selected.lane.label,
          pickReason: selected.pickReason,
          totalChf,
        };
      }
      return {
        kind: "needs_human",
        reason: "bot_fail",
        detail: `Paid but no StockX order number parsed — check VNC / account | url=${url} body="${snippet.slice(0, 160)}"`,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
        totalChf,
      };
    }

    const checkoutType: StockxDesiredLane = stockxOrderNumber.startsWith("01-")
      ? "EXPRESS"
      : stockxOrderNumber.startsWith("03-")
        ? "STANDARD"
        : selected.lane.label === "STANDARD"
          ? "STANDARD"
          : "EXPRESS";

    const linked = await linkStockxBuyToGalaxus({
      galaxusOrderDbId: c.galaxusOrderDbId,
      galaxusOrderId: c.galaxusOrderId,
      lineId: c.lineId,
      unitIndex,
      productName: c.productName,
      gtin: c.gtin,
      sizeEU: c.sizeEU,
      styleId: c.styleId,
      sellChf: c.sellChf,
      stockxOrderNumber,
      supplierCost: totalChf,
      desiredLane: checkoutType,
      stockxCheckoutType: checkoutType,
      estimatedDelivery: totals.eta,
    });

    // Link fail (e.g. StockX # already on another Galaxus line) ≠ easy_buy.
    // "surplus" = the line already holds a LIVE other buy: this pair is extra stock, not a systemic failure.
    if (!linked.ok) {
      return galaxusLinkFailResult(linked, {
        stockxOrderNumber,
        totalChf,
        lane: selected.lane.label,
        pickReason: selected.pickReason,
      });
    }

    return {
      kind: "easy_buy",
      stockxOrderNumber,
      totalChf,
      lane: selected.lane.label,
      pickReason: selected.pickReason,
      link: {
        matchId: linked.matchId,
        unitLinkStatus: linked.unitLinkStatus,
      },
      detail: null,
    };
  } catch (e: any) {
    return {
      kind: "needs_human",
      reason: "bot_fail",
      detail: e?.message || String(e),
    };
  } finally {
    if (appliedPromo) await releasePromoHold(appliedPromo).catch(() => undefined);
    if (ownsContext) await ctx?.close().catch(() => undefined);
  }
}
