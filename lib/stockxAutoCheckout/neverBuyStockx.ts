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
];

export const NEVER_BUY_STOCKX_REASON = "never_buy_stockx";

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

function gtinDigits(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

/** Crocs Flash / Lightning McQueen only. Other Crocs, and Alexander McQueen sneakers, stay buyable. */
export function isFlashMcQueenCrocs(line: NeverBuyLine): boolean {
  const ids = [line.gtin, line.sku, line.mpn, line.supplierPid, line.providerKey];
  for (const raw of ids) {
    const digits = gtinDigits(raw);
    if (digits && FLASH_MCQUEEN_GTIN_SET.has(digits)) return true;
  }
  const hay = `${line.title ?? ""} ${line.sku ?? ""}`;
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

export function isNeverBuyStockx(line: NeverBuyLine): { blocked: boolean; label?: string } {
  const hay = [line.title, line.sku, line.mpn, line.gtin, line.supplierPid, line.providerKey]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  if (isFlashMcQueenCrocs(line)) return { blocked: true, label: "flash_mcqueen_crocs" };
  if (isClassicUltraMini(line)) return { blocked: true, label: "classic_ultra_mini" };
  if (isLowmelSand38or39(line)) return { blocked: true, label: "lowmel_sand_38_39" };
  if (!hay) return { blocked: false };
  for (const e of NEVER_BUY_STOCKX) {
    if (hay.includes(e.token.toUpperCase())) return { blocked: true, label: e.label };
  }
  return { blocked: false };
}
