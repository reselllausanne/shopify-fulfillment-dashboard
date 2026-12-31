import { chooseGalaxusDesiredLane } from "@/lib/stockxAutoCheckout/galaxusLanePolicy";
import {
  MAX_ALL_IN_CHF,
  MAX_LOSS_PCT,
  type StockxDesiredLane,
  type StockxLaneCard,
  type StockxLaneLabel,
  type StockxNeedsHumanReason,
} from "@/lib/stockxAutoCheckout/types";

/** Galaxus DD CSAT: Express if live margin vs sell > 5%. */
export const GALAXUS_CSAT_MIN_MARGIN = 0.05;

/**
 * Ignore bare ask scraps / 0,00 placeholders. Must stay BELOW real cheap all-in
 * sneakers (Stan Smith ~68 CHF) or date-tier parse returns [] → express_unparsed
 * / express_only fail-closed on an otherwise buyable checkout.
 * Item-only "Prix de l'article" (~40–50) stays under this; use XPRESS_ITEM_MIN_CHF
 * for the single-price Xpress synth path.
 */
export const LANE_MIN_ALL_IN_CHF = 50;
/**
 * Single-price Xpress "Prix de l'article" can be well under all-in (fees/ship added
 * to Sous-total). Live subtotal still gates Place Order — only seed the synth path.
 */
export const XPRESS_ITEM_MIN_CHF = 15;

/** Require decimals — bare `\d{1,3}` alone matches "86" from "86,74 CHF" and drops under min. */
const MONEY_RE = String.raw`(\d{1,3}(?:[’'\s]\d{3})*[.,]\d{2})`;
/** Money w/ optional decimals — single-price Xpress shows "119 CHF" (no decimals). */
const MONEY_OPT_DEC_RE = String.raw`(\d{1,3}(?:[’'\s]\d{3})*(?:[.,]\d{2})?)`;
const LANE_LABEL_RE = String.raw`(Standard|Express|Xpress|Fastest|Expedited)`;

/**
 * STANDARD → faster-lane (EXPRESS/EXPEDITED) upgrade. A customer who paid for standard
 * is strictly better off on a faster lane when it costs about the same, and when NO
 * standard lane exists we must still buy (take the faster lane) rather than refuse.
 * Upgrade-by-preference is bounded by pct/delta; "standard missing" always takes faster.
 */
/** Off: a % lets a 300 CHF pair pay 15 CHF more for Express. Only the CHF delta below counts. */
export const STANDARD_UPGRADE_MAX_PCT_DEFAULT = 0;
/** Owner rule (15.12): cheapest lane; Express when it costs at most 5 CHF more than Standard. */
export const STANDARD_UPGRADE_MAX_DELTA_CHF_DEFAULT = 5;
/**
 * Owner rule (18.12): customer satisfaction first. When a faster lane is bought, Expedited
 * (Xpress, already at StockX) wins over normal Express if it costs at most this much more.
 */
export const EXPEDITED_PREFER_MAX_DELTA_CHF_DEFAULT = 5;

function envNum(name: string, def: number): number {
  const v = process.env[name];
  if (v == null || v === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/** `faster` sorted by price. Swap a normal Express pick for Expedited when it costs about the same. */
function preferExpedited(pick: StockxLaneCard, faster: StockxLaneCard[], maxDeltaChf: number): StockxLaneCard {
  if (pick.label === "EXPEDITED") return pick;
  const expedited = faster.find((l) => l.label === "EXPEDITED");
  return expedited && expedited.totalChf - pick.totalChf <= maxDeltaChf ? expedited : pick;
}

export function classifyLaneLabel(raw: string): StockxLaneLabel {
  const t = String(raw || "").toLowerCase();
  if (/\b(expedited|fastest)\b/.test(t)) return "EXPEDITED";
  if (/\b(express|xpress)\b/.test(t)) return "EXPRESS";
  if (/\bstandard\b/.test(t)) return "STANDARD";
  return "UNKNOWN";
}

/** Express family = normal express or the fastest/expedited tier. */
export function isExpressFamily(label: StockxLaneLabel): boolean {
  return label === "EXPRESS" || label === "EXPEDITED";
}

/**
 * Single-price Xpress direct-ship pages show only an item price
 * ("Prix de l'article 119 CHF" / "Item price") and no Standard/Express cards.
 * Parse that item price so a single EXPRESS lane can be synthesized.
 */
export function parseSingleXpressItemPriceChf(
  body: string | null | undefined
): number | null {
  const t = String(body || "");
  // FR sometimes inserts "de" between label and amount ("Prix de l'article\nde\n43 CHF").
  const patterns = [
    new RegExp(
      String.raw`Prix de l['’]article\s*(?:de\s*)?(?:CHF\s*)?${MONEY_OPT_DEC_RE}(?:\s*CHF)?`,
      "i"
    ),
    new RegExp(
      String.raw`Item price\s*(?:from\s*)?(?:CHF\s*)?${MONEY_OPT_DEC_RE}(?:\s*CHF)?`,
      "i"
    ),
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (!m || m.index == null) continue;
    const span = t.slice(m.index, m.index + m[0].length + 4);
    // "233 €" is not 233 CHF. Optional CHF in the pattern must not swallow euros.
    if (/€|\bEUR\b/i.test(span) && !/CHF/i.test(span)) continue;
    const n = moneyToNumber(m[1] ?? null);
    if (n != null && n >= XPRESS_ITEM_MIN_CHF) return n;
  }
  return null;
}

export function moneyToNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^\d,.-]/g, "").replace(/\s/g, "").replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function laneMarginPct(sellChf: number, allInChf: number): number {
  if (!(sellChf > 0) || !(allInChf > 0)) return Number.NEGATIVE_INFINITY;
  return (sellChf - allInChf) / sellChf;
}

export function extractCheckoutSubtotalChf(text: string): number | null {
  const patterns = [
    new RegExp(String.raw`Subtotal\s+CHF\s*${MONEY_RE}`, "i"),
    new RegExp(String.raw`Subtotal\s*${MONEY_RE}\s*CHF`, "i"),
    new RegExp(String.raw`Sous[- ]?total\s+CHF\s*${MONEY_RE}`, "i"),
    new RegExp(String.raw`Sous[- ]?total\s*${MONEY_RE}\s*CHF`, "i"),
    new RegExp(String.raw`Total(?:\s*Price)?\s+CHF\s*${MONEY_RE}`, "i"),
    new RegExp(String.raw`Total(?:\s*Price)?\s*${MONEY_RE}\s*CHF`, "i"),
    new RegExp(String.raw`Total\s*à\s*payer\s*${MONEY_RE}\s*CHF`, "i"),
  ];
  for (const re of patterns) {
    const m = text.match(re);
    const n = moneyToNumber(m?.[1] ?? null);
    // Ignore 0,00 placeholder before lane select.
    if (n != null && n >= LANE_MIN_ALL_IN_CHF) return n;
  }
  return null;
}

export function laneMatchesSubtotal(
  lane: StockxLaneCard,
  subtotalChf: number | null,
  tolChf = 0.51
): boolean {
  if (subtotalChf == null) return false;
  return Math.abs(subtotalChf - lane.totalChf) <= tolChf;
}

function pushLane(
  out: StockxLaneCard[],
  seen: Set<string>,
  rawLabel: string,
  totalChf: number,
  eta: string | null = null
): void {
  const label = classifyLaneLabel(rawLabel);
  if (label === "UNKNOWN") return;
  if (!(totalChf >= LANE_MIN_ALL_IN_CHF)) return;
  const key = `${label}:${totalChf.toFixed(2)}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ label, rawLabel, totalChf, eta });
}

/**
 * Date-only shipping rows without Standard/Express words.
 * en-GB: "3 Nov – 12 Nov\nCHF 122.13"
 * fr-CH: "2 nov. – 11 nov.\n127,50 CHF"  ← was false-OOS killer
 */
function parseDateTierLanes(text: string): StockxLaneCard[] {
  const dateRows: Array<{ eta: string; totalChf: number }> = [];
  const monthTok = String.raw`[A-Za-zÀ-ÿ]{3,12}\.?`;
  const dateSpan = String.raw`((?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)?\s*\d{1,2}\s+${monthTok}(?:\s*[–—-]\s*\d{1,2}\s+${monthTok})?)`;
  // en-US checkout: "November 13 - 21" then "CHF 71.66" (month before day, no Standard word).
  const monthFirst = String.raw`(${monthTok}\s+\d{1,2}(?:\s*[–—-]\s*\d{1,2}(?:\s+${monthTok})?)?)`;
  const patterns = [
    new RegExp(String.raw`${dateSpan}\s*\n?\s*CHF\s*${MONEY_RE}`, "gi"),
    new RegExp(String.raw`${dateSpan}\s*\n?\s*${MONEY_RE}\s*CHF`, "gi"),
    // Same card, up to ~60 chars of noise between date span and price
    new RegExp(String.raw`${dateSpan}[\s\S]{0,60}?CHF\s*${MONEY_RE}`, "gi"),
    new RegExp(String.raw`${dateSpan}[\s\S]{0,60}?${MONEY_RE}\s*CHF`, "gi"),
    new RegExp(String.raw`${monthFirst}\s*\n?\s*CHF\s*${MONEY_RE}`, "gi"),
    new RegExp(String.raw`${monthFirst}\s*\n?\s*${MONEY_RE}\s*CHF`, "gi"),
    new RegExp(String.raw`${monthFirst}[\s\S]{0,60}?CHF\s*${MONEY_RE}`, "gi"),
    new RegExp(String.raw`${monthFirst}[\s\S]{0,60}?${MONEY_RE}\s*CHF`, "gi"),
  ];
  for (const dateRe of patterns) {
    for (const m of text.matchAll(dateRe)) {
      const totalChf = moneyToNumber(m[2]);
      if (totalChf == null || totalChf < LANE_MIN_ALL_IN_CHF) continue;
      dateRows.push({ eta: String(m[1] || "").replace(/\s+/g, " ").trim(), totalChf });
    }
  }
  // Dedup by price (keep first eta)
  const byPrice = new Map<string, { eta: string; totalChf: number }>();
  for (const row of dateRows) {
    const k = row.totalChf.toFixed(2);
    if (!byPrice.has(k)) byPrice.set(k, row);
  }
  const tiers = [...byPrice.values()].sort((a, b) => a.totalChf - b.totalChf);
  const out: StockxLaneCard[] = [];
  const seen = new Set<string>();
  if (tiers.length >= 1) {
    pushLane(out, seen, "Standard", tiers[0]!.totalChf, tiers[0]!.eta);
  }
  if (tiers.length >= 2) {
    // Mid tier ≈ Express/Xpress; last alone if only 2
    const exp = tiers.length >= 3 ? tiers[1]! : tiers[tiers.length - 1]!;
    pushLane(out, seen, "Express", exp.totalChf, exp.eta);
  }
  if (tiers.length >= 3) {
    const last = tiers[tiers.length - 1]!;
    pushLane(out, seen, "Fastest", last.totalChf, last.eta);
  }
  return out;
}

/**
 * Parse Standard / Express / Xpress / Fastest cards + CHF from checkout body.
 * Supports FR "122,13 CHF", en-GB "CHF 122.13", stacked cards, date-only tiers.
 */
export function parseLaneCardsFromText(text: string): StockxLaneCard[] {
  const out: StockxLaneCard[] = [];
  const seen = new Set<string>();

  // Label then amount (CHF suffix or prefix)
  const namedRe = new RegExp(
    String.raw`\b${LANE_LABEL_RE}\b[\s\S]{0,200}?(?:CHF\s*)?${MONEY_RE}(?:\s*CHF)?`,
    "gi"
  );
  for (const match of text.matchAll(namedRe)) {
    const rawLabel = String(match[1] || "").trim();
    const span = text.slice(match.index ?? 0, (match.index ?? 0) + match[0].length + 3);
    if (/€|\bEUR\b/i.test(span) && !/CHF/i.test(span)) continue;
    const totalChf = moneyToNumber(match[2]);
    if (totalChf == null || totalChf <= 0) continue;
    const between = String(match[0] || "").slice(rawLabel.length);
    if (new RegExp(String.raw`\b${LANE_LABEL_RE}\b`, "i").test(between)) continue;
    const around = text.slice(Math.max(0, (match.index ?? 0) - 40), (match.index ?? 0) + 200);
    const etaMatch = around.match(
      /(?:Recevez|Arriv|ETA|d['’]ici le|by)\s*([^\n.]{3,40})/i
    );
    pushLane(out, seen, rawLabel, totalChf, etaMatch?.[1]?.trim() || null);
  }

  // Date-only shipping rows (en-GB) — merge without clobbering named labels
  for (const lane of parseDateTierLanes(text)) {
    pushLane(out, seen, lane.rawLabel, lane.totalChf, lane.eta ?? null);
  }

  return out;
}

/** Distinct all-in shipping prices in body (for fail-closed when Express unlabeled). */
export function countDistinctShippingTierInText(
  text: string,
  maxAllInChf: number = MAX_ALL_IN_CHF
): number {
  const prices = new Set<string>();
  const dateRe = new RegExp(String.raw`CHF\s*${MONEY_RE}`, "gi");
  for (const m of text.matchAll(dateRe)) {
    const n = moneyToNumber(m[1]);
    if (n != null && n >= LANE_MIN_ALL_IN_CHF && n <= maxAllInChf) {
      prices.add(n.toFixed(2));
    }
  }
  const suffixRe = new RegExp(String.raw`${MONEY_RE}\s*CHF`, "gi");
  for (const m of text.matchAll(suffixRe)) {
    const n = moneyToNumber(m[1]);
    if (n != null && n >= LANE_MIN_ALL_IN_CHF && n <= maxAllInChf) {
      prices.add(n.toFixed(2));
    }
  }
  return prices.size;
}

/** Product/size chrome without CHF or ask CTA — SPA/CF hydrate incomplete (retryable). */
export function isCheckoutShellWithoutLanes(body: string | null | undefined): boolean {
  const t = String(body || "");
  if (!t.trim()) return true;
  const noAskRe = /aucune demande|no asks?|make an offer|faire une offre/i;
  const hasPriceRe = new RegExp(
    String.raw`(?:CHF\s*${MONEY_RE})|(?:${MONEY_RE}\s*CHF)`,
    "i"
  );
  const hasLaneUi =
    /\b(standard|express|xpress|fastest|expedited|sous[- ]?total|subtotal)\b/i.test(t) ||
    hasPriceRe.test(t);
  if (hasLaneUi || noAskRe.test(t)) return false;
  // Size-selected buy shell / marketing chrome (Stan Smith #7566 skeleton ~200 chars).
  const hasShell =
    /taille\s*:|size\s*:|nouveautés?\s*vérifiées|verified\s*new|\bretour\b|passer au contenu/i.test(
      t
    );
  return hasShell || t.replace(/\s+/g, "").length < 400;
}

/**
 * StockX "no sellers" checkout = bid-only page (Good Offer / Better Offer / Review Offer).
 * Not a purchase. Never click Review Offer / Confirm Offer.
 */
export function isNoSellersPage(body: string | null | undefined): boolean {
  const t = String(body || "");
  if (/Review Order|Place Order|Vérifier la commande|Passer la commande/i.test(t)) return false;
  return isRegionRefusedPage(t) || /no sellers to buy from|there are no sellers|aucun vendeur|pas de vendeur|review offer|good offer|better offer/i.test(t);
}

/**
 * StockX has sellers but does not sell this item in our country (LEGO 43222, 2026-12-30: 6 sellers in the price
 * feed, refused at every try). The feed gives no sign of it: only this page does. Same verdict as "no sellers",
 * its own words, because waiting for a seller changes nothing.
 */
export function isRegionRefusedPage(body: string | null | undefined): boolean {
  return /not available to be bought in your region|pas disponible [^.\n]{0,30}dans votre r[ée]gion/i.test(String(body || ""));
}

/** Kept in the verdict's detail; `isRegionRefusedDetail` reads it back. */
export const REGION_REFUSED_DETAIL = "region refused: StockX does not sell this item in Switzerland";
export function isRegionRefusedDetail(detail: string | null | undefined): boolean {
  return /\bregion refused\b/i.test(String(detail || ""));
}

/**
 * When lanes parse EMPTY, read raw checkout/PDP body to tell TRUE out-of-stock
 * from a parser miss (buyable, Express-only) or soft hydrate fail. Distinguishes:
 *  - `oos_no_ask`  : body says "aucune demande" / "no asks" / "make an offer" and
 *                    shows NO CHF price → genuinely nobody selling this size.
 *                    Only this one is safe to tell a customer "unavailable".
 *  - `express_only`: a single buyable signal is present (e.g. "il n'en reste que 1",
 *                    "Prix de l'article", Xpress/Express) but STANDARD was not parsed
 *                    → buyable, NOT out of stock (parser miss).
 *  - `proxy_blank` : product/size chrome or truncated shell, no CHF/lanes/ask CTA
 *                    → incomplete hydrate / CF — retry, NOT hard OOS.
 *  - `oos`         : unknown / unparseable (keep the conservative default).
 */
/**
 * StockX /buy/ page stuck on the size picker ("Select Size" + tiles + Cancel):
 * ?size= token not recognised. NOT a proxy problem; the right tile must be clicked.
 */
export function isSizeGridBody(body: string | null | undefined): boolean {
  const t = String(body || "");
  // fr-fr picker is half translated: "Sélectionnez du Size" (seen on Ugg enfant / Li-Ning / Toddler dumps).
  if (
    !/Select Size|Choose Size|Sélectionner la taille|Choisir la taille|S[ée]lectionnez\s+(?:du\s+|la\s+)?(?:Size|taille)/i.test(
      t
    )
  ) {
    return false;
  }
  return !/Review Order|Place Order|Subtotal|Sous[- ]?total|Vérifier la commande|Passer commande/i.test(t);
}

/**
 * StockX /buy/ page opened on the bid tab ("Fixez votre prix", offer expiry, "Vérifier l'offre"):
 * no ship lanes render until the "Acheter maintenant" tab is clicked.
 */
export function isBidModeBody(body: string | null | undefined): boolean {
  const t = String(body || "");
  if (!/Expiration de l['’]offre|Bid Expiration|Offer Expiration|Vérifier l['’]offre|Review (?:Bid|Offer)/i.test(t)) {
    return false;
  }
  return /Acheter maintenant|Buy Now/i.test(t);
}

/**
 * Size-picker tile for an EU size: innerText is "EU 38" + newline + price. Price is "CHF 76",
 * "76 CHF", "€111" (guest/EU region) or an offer-only label. "EU 38" must never match "EU 38.5".
 */
export function euSizeTilePattern(size: string): RegExp {
  const esc = String(size).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const num = String.raw`[\d’'.,]+`;
  return new RegExp(
    String.raw`^EU\s*${esc}\s+(?:CHF\s*${num}|${num}\s*CHF|[€$£]\s*${num}|${num}\s*[€$£]|${num}\s*EUR|Offer|Offre|Make an offer|Faire une offre)\s*$`,
    "i"
  );
}

/**
 * Size-picker tile for a US token ("9.5", "6T", "6Y", "M 9.5"): "US M 9.5" / "US 6T" + newline + price.
 * Used when the product has no EU tab (Li-Ning: "Size: US M" only). "9.5" never matches "19.5".
 */
export function usSizeTilePattern(token: string): RegExp {
  const raw = String(token).replace(/^US\s*/i, "").trim();
  const num = String.raw`[\d’'.,]+`;
  const price = String.raw`(?:CHF\s*${num}|${num}\s*CHF|[€$£]\s*${num}|${num}\s*[€$£]|${num}\s*EUR|Offer|Offre|Make an offer|Faire une offre)`;
  // Women's token "9W": StockX shows "US W 9". A bare "US 9" or the "2E Wide" tile is another size.
  const women = raw.match(/^([0-9]+(?:\.[0-9]+)?)W$/i);
  if (women) {
    const esc = women[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(String.raw`^US\s*W\s*${esc}\s+${price}\s*$`, "i");
  }
  const clean = raw.replace(/^[MW]\s*/i, "").trim();
  const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`^US\s*(?:[MW]\s*)?${esc}\s+${price}\s*$`, "i");
}

export function classifyEmptyLaneReason(
  body: string | null | undefined
): "oos_no_ask" | "express_only" | "proxy_blank" | "oos" {
  const t = String(body || "");
  if (isNoSellersPage(t)) return "oos_no_ask";
  const noAskRe = /aucune demande|no asks?|make an offer|faire une offre/i;
  const buyableRe =
    /il n['’]en reste que\s*\d|prix de l['’]article|\b(xpress|express)\b/i;
  // Any CHF money token on the page (prefix or suffix form).
  const hasPriceRe = new RegExp(
    String.raw`(?:CHF\s*${MONEY_RE})|(?:${MONEY_RE}\s*CHF)`,
    "i"
  );
  const hasPrice = hasPriceRe.test(t);

  if (noAskRe.test(t) && !hasPrice) return "oos_no_ask";
  if (buyableRe.test(t) || hasPrice) return "express_only";
  if (isCheckoutShellWithoutLanes(t)) return "proxy_blank";
  return "oos";
}

export type ChooseLaneResult =
  | { ok: true; lane: StockxLaneCard }
  | {
      ok: false;
      reason: Extract<
        StockxNeedsHumanReason,
        "oos" | "multi_price" | "wrong_lane_only" | "cap" | "express_unparsed"
      >;
      lane: null;
    };

/**
 * Pick StockX ask lane. Never returns Express when desired=STANDARD.
 * If desired lane missing under cap → hard (wrong_lane_only / cap / oos).
 */
export function chooseLane(
  desired: StockxDesiredLane,
  lanes: StockxLaneCard[],
  maxAllInChf: number = MAX_ALL_IN_CHF,
  opts?: {
    /** STANDARD→faster accepted if faster <= standard*(1+pct). Default env STOCKX_STANDARD_UPGRADE_MAX_PCT. */
    standardUpgradeMaxPct?: number;
    /** …or if (faster-standard) <= delta CHF. Default env STOCKX_STANDARD_UPGRADE_MAX_DELTA_CHF. */
    standardUpgradeMaxDeltaChf?: number;
    /** Expedited over Express if (expedited-express) <= delta CHF. Default env STOCKX_EXPEDITED_PREFER_MAX_DELTA_CHF. */
    expeditedPreferMaxDeltaChf?: number;
  }
): ChooseLaneResult {
  if (!lanes.length) return { ok: false, reason: "oos", lane: null };

  const underCap = lanes.filter((l) => l.totalChf <= maxAllInChf);

  if (desired === "EXPRESS") {
    const normals = underCap
      .filter((l) => l.label === "EXPRESS")
      .sort((a, b) => a.totalChf - b.totalChf);
    const expedited = underCap
      .filter((l) => l.label === "EXPEDITED")
      .sort((a, b) => a.totalChf - b.totalChf);

    if (!normals.length && !expedited.length) {
      const anyExpress = lanes.filter((l) => isExpressFamily(l.label));
      if (anyExpress.length > 0) return { ok: false, reason: "cap", lane: null };
      // Only STANDARD offered: buy it (price gate downstream) instead of parking the order.
      const otherUnderCap = underCap
        .filter((l) => l.label === "STANDARD")
        .sort((a, b) => a.totalChf - b.totalChf);
      if (otherUnderCap.length > 0) return { ok: true, lane: otherUnderCap[0]! };
      return { ok: false, reason: "oos", lane: null };
    }

    // The web shop promises Express from the expedited lane (pre-verified, already at StockX).
    if (expedited.length) return { ok: true, lane: expedited[0]! };

    // Ambiguous only when 2+ DISTINCT normal-express prices.
    const normalPrices = new Set(normals.map((l) => l.totalChf.toFixed(2)));
    if (normalPrices.size > 1) return { ok: false, reason: "multi_price", lane: null };
    return { ok: true, lane: normals[0]! };
  }

  // desired === "STANDARD" — a faster lane is strictly better service for the customer,
  // so UPGRADE to EXPRESS/EXPEDITED when it is ~same price, and when NO standard lane
  // exists take the faster lane rather than refusing (never go slower than standard).
  // Still bounded by the all-in cap here + the margin gate downstream.
  const stdPct =
    opts?.standardUpgradeMaxPct ??
    envNum("STOCKX_STANDARD_UPGRADE_MAX_PCT", STANDARD_UPGRADE_MAX_PCT_DEFAULT);
  const stdDelta =
    opts?.standardUpgradeMaxDeltaChf ??
    envNum("STOCKX_STANDARD_UPGRADE_MAX_DELTA_CHF", STANDARD_UPGRADE_MAX_DELTA_CHF_DEFAULT);
  const expeditedDelta =
    opts?.expeditedPreferMaxDeltaChf ??
    envNum("STOCKX_EXPEDITED_PREFER_MAX_DELTA_CHF", EXPEDITED_PREFER_MAX_DELTA_CHF_DEFAULT);

  const standards = underCap
    .filter((l) => l.label === "STANDARD")
    .sort((a, b) => a.totalChf - b.totalChf);
  const fasterUnderCap = underCap
    .filter((l) => isExpressFamily(l.label))
    .sort((a, b) => a.totalChf - b.totalChf);

  if (standards.length === 0) {
    // No standard lane: take the cheapest faster lane under cap (don't refuse the buy).
    if (fasterUnderCap.length > 0) {
      return { ok: true, lane: preferExpedited(fasterUnderCap[0]!, fasterUnderCap, expeditedDelta) };
    }
    const standardAny = lanes.filter((l) => l.label === "STANDARD");
    if (standardAny.length > 0) return { ok: false, reason: "cap", lane: null };
    // Nothing standard anywhere, nothing faster under cap → over-cap express or OOS.
    if (lanes.some((l) => isExpressFamily(l.label))) return { ok: false, reason: "cap", lane: null };
    return { ok: false, reason: "oos", lane: null };
  }

  const priceKeys = new Set(standards.map((l) => l.totalChf.toFixed(2)));
  if (priceKeys.size > 1) return { ok: false, reason: "multi_price", lane: null };

  const chosenStd = standards[0]!;
  // Upgrade to a faster lane if it costs about the same (few CHF / small %).
  const cheapestFaster = fasterUnderCap[0] ?? null;
  if (cheapestFaster) {
    const upgrade =
      cheapestFaster.totalChf <= chosenStd.totalChf * (1 + stdPct) ||
      cheapestFaster.totalChf - chosenStd.totalChf <= stdDelta;
    if (upgrade) return { ok: true, lane: preferExpedited(cheapestFaster, fasterUnderCap, expeditedDelta) };
  }
  return { ok: true, lane: chosenStd };
}

export type ChooseGalaxusLaneResult =
  | { ok: true; lane: StockxLaneCard; reason: string }
  | {
      ok: false;
      reason: "no_lane_under_cap" | "margin_abort" | "express_unparsed";
      detail: string;
    };

/**
 * Galaxus HARD RULE lane pick from LIVE checkout cards:
 * EXPRESS default; STANDARD only when standard ≤ express * ratio (~50%).
 * Does NOT use Shopify customer-express detection.
 */
export function chooseLaneByGalaxusExpressFirst(
  lanes: StockxLaneCard[],
  options?: {
    maxAllInChf?: number;
    standardMaxRatioOfExpress?: number;
    /** Distinct CHF tiers in raw text — fail closed if Express unparsed. */
    shippingTierInText?: number;
  }
): ChooseGalaxusLaneResult {
  const maxAllInChf = options?.maxAllInChf ?? MAX_ALL_IN_CHF;
  const under = lanes
    .filter(
      (l) =>
        l.totalChf >= LANE_MIN_ALL_IN_CHF &&
        l.totalChf <= maxAllInChf &&
        (isExpressFamily(l.label) || l.label === "STANDARD")
    )
    .sort((a, b) => a.totalChf - b.totalChf);

  if (!under.length) {
    return { ok: false, reason: "no_lane_under_cap", detail: "no lanes under cap" };
  }

  const exp = under.filter((l) => isExpressFamily(l.label))[0] ?? null;
  const std = under.filter((l) => l.label === "STANDARD")[0] ?? null;
  const tiers =
    options?.shippingTierInText ??
    new Set(under.map((l) => l.totalChf.toFixed(2))).size;

  if (!exp && tiers >= 2) {
    return {
      ok: false,
      reason: "express_unparsed",
      detail: `tiers=${tiers} std=${std?.totalChf ?? "n/a"}`,
    };
  }

  const desired = chooseGalaxusDesiredLane(
    exp?.totalChf ?? null,
    std?.totalChf ?? null,
    options?.standardMaxRatioOfExpress
  );
  if (!desired) {
    return { ok: false, reason: "no_lane_under_cap", detail: "no desired lane" };
  }

  const pick = chooseLane(desired, lanes, maxAllInChf);
  if (!pick.ok || !pick.lane) {
    return {
      ok: false,
      reason: "no_lane_under_cap",
      detail: `desired=${desired} pick=${pick.ok ? "ok" : pick.reason}`,
    };
  }

  const ratioNote =
    exp && std
      ? ` std/exp=${((std.totalChf / exp.totalChf) * 100).toFixed(0)}%`
      : exp
        ? " express-only"
        : " standard-only";
  return {
    ok: true,
    lane: pick.lane,
    reason: `galaxus_${desired}${ratioNote}`,
  };
}

/** Max loss vs sell price for the night buyer (= MAX_LOSS_PCT, default 10 %, env STOCKX_MAX_LOSS_PCT). */
export const GALAXUS_NOLOSS_MAX_STANDARD_LOSS = MAX_LOSS_PCT;

/**
 * Galaxus night-buyer lane rule (LIVE checkout cards):
 * - EXPRESS if on page and margin >= 0 (no loss)
 * - else STANDARD if loss <= MAX_LOSS_PCT (default 10 %)
 * - else EXPRESS if loss <= MAX_LOSS_PCT (Standard missing or dearer)
 * - else abort (report sell / ask / margin)
 * Standard-only pages (no Express card) are fine: Standard when loss <= MAX_LOSS_PCT.
 */
export function chooseLaneByGalaxusNoLoss(
  sellChf: number,
  lanes: StockxLaneCard[],
  options?: { maxAllInChf?: number; ignoreMargin?: boolean }
): ChooseGalaxusLaneResult {
  const maxAllInChf = options?.maxAllInChf ?? MAX_ALL_IN_CHF;
  const under = lanes
    .filter(
      (l) =>
        l.totalChf >= LANE_MIN_ALL_IN_CHF &&
        l.totalChf <= maxAllInChf &&
        (isExpressFamily(l.label) || l.label === "STANDARD")
    )
    .sort((a, b) => a.totalChf - b.totalChf);
  if (!under.length) {
    const seen = lanes.map((l) => `${l.label}:${l.totalChf}`).join(",") || "none";
    return { ok: false, reason: "no_lane_under_cap", detail: `sell=${sellChf} cap=${maxAllInChf} lanes=${seen}` };
  }
  if (options?.ignoreMargin) {
    const cheapest = under[0]!;
    return {
      ok: true,
      lane: cheapest,
      reason: `line_cap ${cheapest.label} ${cheapest.totalChf}<=${maxAllInChf}`,
    };
  }
  const exp = under.filter((l) => isExpressFamily(l.label))[0] ?? null;
  const std = under.filter((l) => l.label === "STANDARD")[0] ?? null;
  const expMargin = exp ? laneMarginPct(sellChf, exp.totalChf) : null;
  const stdMargin = std ? laneMarginPct(sellChf, std.totalChf) : null;
  if (exp && expMargin != null && expMargin >= 0) {
    return {
      ok: true,
      lane: exp,
      reason: `noloss_EXP margin ${(expMargin * 100).toFixed(1)}%`,
    };
  }
  if (std && stdMargin != null && stdMargin >= -GALAXUS_NOLOSS_MAX_STANDARD_LOSS) {
    return {
      ok: true,
      lane: std,
      reason: `noloss_STD margin ${(stdMargin * 100).toFixed(1)}%`,
    };
  }
  // Only Express is within the accepted loss (Standard missing or too dear).
  if (exp && expMargin != null && expMargin >= -MAX_LOSS_PCT) {
    return {
      ok: true,
      lane: exp,
      reason: `loss_EXP margin ${(expMargin * 100).toFixed(1)}%`,
    };
  }
  return {
    ok: false,
    reason: "margin_abort",
    detail: `sell=${sellChf} exp=${exp?.totalChf ?? "n/a"} (${expMargin == null ? "n/a" : (expMargin * 100).toFixed(1) + "%"}) std=${std?.totalChf ?? "n/a"} (${stdMargin == null ? "n/a" : (stdMargin * 100).toFixed(1) + "%"})`,
  };
}

/**
 * @deprecated Prefer chooseLaneByGalaxusExpressFirst (HARD RULE: EXPRESS default,
 * STANDARD only when ~50% cheaper). Kept for legacy CSAT margin-vs-sell callers.
 *
 * Galaxus DD / CSAT lane pick (LIVE prices only):
 * - Express if margin > 5% vs sell
 * - Standard only if Express missing or Express margin dead
 * - Fail closed when ≥2 shipping tiers visible but Express not parsed
 */
export function chooseLaneByCsAtMargin(
  sellChf: number,
  lanes: StockxLaneCard[],
  options?: {
    maxAllInChf?: number;
    minMargin?: number;
    /** Distinct CHF tiers seen in raw checkout text (optional fail-closed signal). */
    shippingTierInText?: number;
  }
): ChooseGalaxusLaneResult {
  const maxAllInChf = options?.maxAllInChf ?? MAX_ALL_IN_CHF;
  const minMargin = options?.minMargin ?? GALAXUS_CSAT_MIN_MARGIN;

  const under = lanes
    .filter(
      (l) =>
        l.totalChf >= LANE_MIN_ALL_IN_CHF &&
        l.totalChf <= maxAllInChf &&
        (isExpressFamily(l.label) || l.label === "STANDARD")
    )
    .sort((a, b) => a.totalChf - b.totalChf);

  if (!under.length) {
    return { ok: false, reason: "no_lane_under_cap", detail: `sell=${sellChf}` };
  }

  // Expedited counts as express-equivalent (cheapest express-family lane).
  const exp = under.filter((l) => isExpressFamily(l.label))[0];
  const std = under.filter((l) => l.label === "STANDARD")[0];
  const tiers =
    options?.shippingTierInText ??
    new Set(under.map((l) => l.totalChf.toFixed(2))).size;

  // Fail closed: multi-tier UI but Express never labeled/parsed
  if (!exp && tiers >= 2) {
    return {
      ok: false,
      reason: "express_unparsed",
      detail: `tiers=${tiers} std=${std?.totalChf ?? "n/a"} sell=${sellChf}`,
    };
  }

  if (exp) {
    const expMargin = laneMarginPct(sellChf, exp.totalChf);
    if (expMargin > minMargin) {
      return {
        ok: true,
        lane: exp,
        reason: `EXP margin ${(expMargin * 100).toFixed(1)}%>${(minMargin * 100).toFixed(0)}%`,
      };
    }
  }

  if (std) {
    const stdMargin = laneMarginPct(sellChf, std.totalChf);
    if (stdMargin > minMargin) {
      return {
        ok: true,
        lane: std,
        reason: `STD margin ${(stdMargin * 100).toFixed(1)}%>${(minMargin * 100).toFixed(0)}% (EXP ${
          exp ? `${(laneMarginPct(sellChf, exp.totalChf) * 100).toFixed(1)}%` : "missing"
        })`,
      };
    }
  }

  return {
    ok: false,
    reason: "margin_abort",
    detail: `exp=${exp?.totalChf ?? "n/a"} std=${std?.totalChf ?? "n/a"} sell=${sellChf}`,
  };
}

/** Shopify auto path: sale ≥ total (not Galaxus 5% CSAT). */
export function marginOk(saleChf: number | null, totalChf: number | null): boolean {
  if (saleChf == null || totalChf == null) return false;
  return saleChf * (1 + MAX_LOSS_PCT) + 0.001 >= totalChf;
}
