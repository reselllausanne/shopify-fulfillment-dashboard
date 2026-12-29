import fs from "node:fs";
import path from "node:path";

/**
 * Hard never-buy list: products that must NEVER be bought on StockX (any buyer:
 * Galaxus night buyer, Shopify batch/express buyer, manual checkout helpers).
 *
 * Match is a case-insensitive substring on title, sku, mpn, gtin, supplierPid,
 * providerKey. Keep entries specific (MPN / GTIN / STX_ sku), never a brand word.
 *
 * 2026-11-26: Nike Varsity Elite Backpack White/Black/Metallic Silver (32 L),
 * HM9965-010. Warehouse stock exists; the auto buyer bought bags on StockX anyway.
 */
export const NEVER_BUY_STOCKX: ReadonlyArray<{ token: string; label: string }> = [
  { token: "HM9965-010", label: "nike_varsity_elite_backpack_hm9965" },
  { token: "STX_198480965312", label: "nike_varsity_elite_backpack_hm9965" },
  { token: "198480965312", label: "nike_varsity_elite_backpack_hm9965" },
  // 2026-12-11: StockX pairs at ~80 CHF were not the product we sold (8 bought before anyone noticed).
  { token: "S70739-13", label: "saucony_progrid_omni9_black_silver_grey" },
  { token: "PROGRID OMNI 9 BLACK SILVER GREY", label: "saucony_progrid_omni9_black_silver_grey" },
  { token: "195021205173", label: "saucony_progrid_omni9_black_silver_grey" },
  { token: "195021205203", label: "saucony_progrid_omni9_black_silver_grey" },
  { token: "195021205210", label: "saucony_progrid_omni9_black_silver_grey" },
  { token: "195021205227", label: "saucony_progrid_omni9_black_silver_grey" },
  // 2026-12-14: Black/White only, ~50 in our stock; Galaxus names it only "Nike Pro Therma-Fit" (3 bought on StockX).
  { token: "887791072221", label: "nike_pro_hyperwarm_hood" },
  { token: "HYPERWARM HOOD BLACK/WHITE", label: "nike_pro_hyperwarm_hood" },
  // 2026-12-28: women's Dunk Low Khaki Leopard only. Galaxus size 39 is titled just "Nike Dunk Low Retro".
  { token: "IM6687-262", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "KHAKI TEAM RED PEARL WHITE", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "KHAKI LEOPARD", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486345675", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486349840", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486347815", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486350082", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486349338", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486349079", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486347723", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486350402", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486348577", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486349536", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486347532", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486346405", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486348508", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486347426", label: "nike_dunk_khaki_leopard_im6687" },
  { token: "198486347846", label: "nike_dunk_khaki_leopard_im6687" },
];

/**
 * Underwear and socks are never bought on StockX (user 2026-12-11: "les chaussettes, comme les slips").
 * Plural "socks" only: Nike Sock Dart / Balenciaga Speed Sock are sneakers. "Slip" only as a word
 * on its own, never Slip-On, Slipper or Slipstream.
 */
const UNDERWEAR_SOCKS_RE =
  /\b(socks|chaussettes?|boxers?|boxer\s*briefs?|briefs|underwear|unterw[äa]sche|unterhosen?|calzini|calzettoni)\b|\bslips?\b(?![-\s]?(?:on|ons)\b)|\bhanes\b/i;

export function isUnderwearOrSocks(line: NeverBuyLine): boolean {
  const hay = `${line.title ?? ""} ${line.sku ?? ""}`;
  return UNDERWEAR_SOCKS_RE.test(hay);
}

/**
 * Beanies / toques / bonnets — never auto-buy on StockX (user 2026-12-15).
 * Word-boundary: sneakers and apparel without these hat words stay buyable.
 */
const BEANIE_HAT_RE = /\b(beanie|toque|bonnet|m[uü]tze|watch\s*cap)\b/i;

export function isBeanieHat(line: NeverBuyLine): boolean {
  const hay = `${line.title ?? ""} ${line.sku ?? ""}`;
  return BEANIE_HAT_RE.test(hay);
}

export const NEVER_BUY_STOCKX_REASON = "never_buy_stockx";

/**
 * Runtime never-buy list, editable on the VPS without a deploy (a deploy kills the Galaxus feed run).
 * File: $STOCKX_NEVER_BUY_FILE, else <NIGHT_BUYER_DATA_DIR or ./.data>/stockx-never-buy.json.
 * Format: JSON array of `{ "token": "HM9965-010", "label": "why" }` or plain token strings.
 * Same substring match as NEVER_BUY_STOCKX. Tokens shorter than 6 chars are ignored (no brand words).
 * Re-read when the file mtime changes; a missing or broken file means "no extra entries" (code list still applies).
 */
export const RUNTIME_NEVER_BUY_MIN_TOKEN = 6;

export function runtimeNeverBuyFile(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.STOCKX_NEVER_BUY_FILE ?? "").trim();
  if (explicit) return explicit;
  const dir = env.NIGHT_BUYER_DATA_DIR || path.join(process.cwd(), ".data");
  return path.join(dir, "stockx-never-buy.json");
}

/** Pure: parse the runtime file content. Invalid rows are dropped. */
export function parseRuntimeNeverBuy(raw: string): Array<{ token: string; label: string }> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: Array<{ token: string; label: string }> = [];
  for (const row of data) {
    const token = String(typeof row === "string" ? row : (row as { token?: unknown })?.token ?? "").trim();
    if (token.length < RUNTIME_NEVER_BUY_MIN_TOKEN) continue;
    const rawLabel = typeof row === "string" ? "" : String((row as { label?: unknown })?.label ?? "").trim();
    out.push({ token, label: rawLabel || `runtime:${token}` });
  }
  return out;
}

let runtimeCache: { file: string; mtimeMs: number; entries: Array<{ token: string; label: string }> } | null = null;

export function runtimeNeverBuyEntries(env: NodeJS.ProcessEnv = process.env): Array<{ token: string; label: string }> {
  const file = runtimeNeverBuyFile(env);
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    runtimeCache = null;
    return [];
  }
  if (runtimeCache && runtimeCache.file === file && runtimeCache.mtimeMs === mtimeMs) return runtimeCache.entries;
  let entries: Array<{ token: string; label: string }> = [];
  try {
    entries = parseRuntimeNeverBuy(fs.readFileSync(file, "utf8"));
  } catch {
    entries = [];
  }
  runtimeCache = { file, mtimeMs, entries };
  return entries;
}

/** Vintage Flash / Lightning McQueen clogs. Local stock, sold at 77 CHF. Never StockX. */
export const FLASH_MCQUEEN_CROCS_GTINS = ["191448538825", "191448430907", "191448430952"] as const;

const FLASH_MCQUEEN_GTIN_SET = new Set<string>(FLASH_MCQUEEN_CROCS_GTINS);

/**
 * UGG Lowmel colorway Sand, sizes 38, 39 and 40
 * (women's 1144032-SAN 38/39/40, kids 1152410K-SAN 38).
 * Other Lowmel colors, and Sand in other sizes, stay buyable.
 * Label stays `lowmel_sand_38_39` so existing night-state reasons still match.
 */
export const LOWMEL_SAND_3839_GTINS = [
  "196565724335",
  "196565724373",
  "196565724380",
  "196565669575",
] as const;

const LOWMEL_SAND_3839_SET = new Set<string>(LOWMEL_SAND_3839_GTINS);

/** Lowmel Sand 38/39/40 only. Other Lowmel colors and Sand sizes stay buyable. */
export function isLowmelSand38or39(line: NeverBuyLine): boolean {
  const ids = [line.gtin, line.sku, line.mpn, line.supplierPid, line.providerKey];
  for (const raw of ids) {
    const digits = gtinDigits(raw);
    if (digits && LOWMEL_SAND_3839_SET.has(digits)) return true;
  }
  const hay = `${line.title ?? ""} ${line.sku ?? ""}`;
  if (!/lowmel/i.test(hay) || !/\bsand\b/i.test(hay)) return false;
  if (/meadow|regal|castle/i.test(hay)) return false;
  return /(?:^|[^0-9])(?:eu\s*)?(?:38|39|40)(?:[^0-9]|$)/i.test(hay);
}

/** Classic Ultra Mini boot. Not Ultra Mini Platform, Cityfunc, Biarritz, or Weather Hybrid. */
export const CLASSIC_ULTRA_MINI_STYLES = ["1116109", "1137391"] as const;

/**
 * Galaxus shortened this kids Platform to "Ugg Classic Ultra Mini (38)".
 * GTIN is the Platform boot, which stays buyable.
 */
const ULTRA_MINI_PLATFORM_GTINS = new Set(["196565964670"]);

/**
 * Plain Classic Ultra Mini (styles 1116109 women's, 1137391 men's).
 * Ultra Mini Platform stays buyable. A title that only says Platform never matches.
 */
export function isClassicUltraMini(line: NeverBuyLine): boolean {
  const blob = [line.title, line.sku, line.mpn, line.supplierPid, line.providerKey]
    .map((v) => String(v ?? ""))
    .join(" ");
  if (/platform/i.test(blob)) return false;
  const gtin = gtinDigits(line.gtin);
  if (gtin && ULTRA_MINI_PLATFORM_GTINS.has(gtin)) return false;
  if (/(?:^|[^0-9])(?:1116109|1137391)(?:[^0-9]|$)/.test(blob)) return true;
  const title = String(line.title ?? "");
  return /classic\s+ultra\s+mini/i.test(title) || /ultra\s+classic\s+mini/i.test(title);
}

/**
 * UGG made with another brand or a designer: never our stock, bought on StockX like any pair (user 2026-12-29:
 * « la ugg palace aussi on buy, c'était que certaines ugg qui étaient lock »). A Palace mini, style 1172071, had
 * stayed unbought since the order because its name says « Mini ».
 */
const UGG_COLLAB_RE =
  /\b(palace|madhappy|telfar|reese\s+cooper|sacai|jeremy\s+scott|bape|bathing\s+ape|stampd|gallery\s+dept|post\s+malone|white\s+mountaineering|molly\s+goddard|feng\s+chen\s+wang|collina\s+strada|eckhaus\s+latta|opening\s+ceremony|asos|y\/?project|kith|supreme|stussy|end\.?\s+clothing|atmos)\b/i;

export function isUggCollab(line: NeverBuyLine): boolean {
  const blob = [line.title, line.sku, line.mpn].map((v) => String(v ?? "")).join(" ");
  if (/(?:^|[^0-9])1172071(?:[^0-9]|$)/.test(blob)) return true;
  return /\bugg\b/i.test(blob) && UGG_COLLAB_RE.test(blob);
}

/**
 * UGG stock we manage ourselves (user 2026-12-11): every Lowmel (all colors, all sizes), every UGG
 * Mini boot (Classic Mini II, Ultra Mini, Mini Dipper…) and every Platform.
 * Supersedes the narrower Lowmel Sand 38-40 and Ultra-Mini-not-Platform rules.
 * Bailey Bow is bought on StockX (user 2026-12-17).
 */
export function isUggStockManaged(line: NeverBuyLine): boolean {
  const blob = [line.title, line.sku, line.mpn, line.supplierPid, line.providerKey].map((v) => String(v ?? "")).join(" ");
  if (/bailey\s*bow/i.test(blob)) return false;
  if (/lowmel/i.test(blob)) return true;
  if (/(?:^|[^0-9])(?:1144032|1152410|1016222|1116109|1137391|1135092)(?:[^0-9]|$)/.test(blob)) return true;
  return /\bugg\b/i.test(blob) && /\bmini\b|\bplatform\b/i.test(blob);
}

function gtinDigits(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** Our Flash McQueen stock: style 205759-610 (36-37, 42-43, 46-47). */
const FLASH_MCQUEEN_STYLE = /(?:^|[^0-9])205759-610(?:[^0-9]|$)/;

/**
 * Only the Flash McQueen clogs we stock (GTIN or style 205759-610). Other McQueen Crocs
 * (Crocband Cars Dinoco 213582-90H, user 15.12) are bought on StockX. The title is used only
 * when the line carries no GTIN and no SKU (old Galaxus rows).
 */
export function isFlashMcQueenCrocs(line: NeverBuyLine): boolean {
  const ids = [line.gtin, line.sku, line.mpn, line.supplierPid, line.providerKey];
  for (const raw of ids) {
    const digits = gtinDigits(raw);
    if (digits && FLASH_MCQUEEN_GTIN_SET.has(digits)) return true;
    if (FLASH_MCQUEEN_STYLE.test(String(raw ?? ""))) return true;
  }
  if (gtinDigits(line.gtin) || String(line.sku ?? "").trim()) return false;
  const hay = `${line.title ?? ""}`;
  if (!/crocs/i.test(hay)) return false;
  return /lightning\s*mcqueen|flash\s*mcqueen|\bmcqueen\b/i.test(hay);
}

export type NeverBuyLine = {
  title?: string | null;
  sku?: string | null;
  mpn?: string | null;
  gtin?: string | null;
  supplierPid?: string | null;
  providerKey?: string | null;
};

export type NeverBuyOptions = {
  /**
   * Galaxus direct delivery: every line is bought on StockX (user 2026-12-17). The UGG stock
   * rules only hold for warehouse orders.
   */
  directDelivery?: boolean;
};

export function isNeverBuyStockx(line: NeverBuyLine, opts: NeverBuyOptions = {}): { blocked: boolean; label?: string } {
  const hay = [line.title, line.sku, line.mpn, line.gtin, line.supplierPid, line.providerKey]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  if (isFlashMcQueenCrocs(line)) return { blocked: true, label: "flash_mcqueen_crocs" };
  if (!opts.directDelivery && !isUggCollab(line)) {
    if (isClassicUltraMini(line)) return { blocked: true, label: "classic_ultra_mini" };
    if (isUggStockManaged(line)) return { blocked: true, label: "ugg_stock_managed" };
    if (isLowmelSand38or39(line)) return { blocked: true, label: "lowmel_sand_38_39" };
  }
  if (isUnderwearOrSocks(line)) return { blocked: true, label: "underwear_socks" };
  if (isBeanieHat(line)) return { blocked: true, label: "beanie_hat" };
  if (!hay) return { blocked: false };
  for (const e of NEVER_BUY_STOCKX) {
    if (hay.includes(e.token.toUpperCase())) return { blocked: true, label: e.label };
  }
  for (const e of runtimeNeverBuyEntries()) {
    if (hay.includes(e.token.toUpperCase())) return { blocked: true, label: e.label };
  }
  return { blocked: false };
}
