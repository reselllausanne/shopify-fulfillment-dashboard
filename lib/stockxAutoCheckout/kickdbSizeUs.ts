import { prisma } from "@/app/lib/prisma";
import { stockxSizeQueryFromKickdbLabel } from "@/lib/stockxAutoCheckout/sizeUsFallback";

/** "EU 38" / "38 " / "38,5" → "38" / "38.5". */
export function normalizeEuLabel(raw: string): string {
  return String(raw ?? "")
    .replace(/^EU\s*/i, "")
    .trim()
    .replace(/,/g, ".");
}

/**
 * "EU 41 1/3", "41⅓", "44,5" → 41.333…, 44.5. Null when it is not an EU shoe number (16 to 60): letters,
 * US numbers in an EU column and one-size never count. Number("41 1/3") is NaN: thirds were skipped by
 * every size check until 2026-12-30.
 */
export function euSizeNumber(raw: string | null | undefined): number | null {
  const s = normalizeEuLabel(String(raw ?? "")).replace(/\s*⅓/, " 1/3").replace(/\s*⅔/, " 2/3");
  const m = s.match(/^(\d{1,2}(?:\.\d+)?)(?:\s+([12])\/3)?$/);
  if (!m) return null;
  const n = Number(m[1]) + (m[2] ? Number(m[2]) / 3 : 0);
  return n >= 16 && n < 60 ? n : null;
}

/** Pure. Both are EU shoe numbers and they are not the same size. */
export function euSizesDiffer(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = euSizeNumber(a);
  const y = euSizeNumber(b);
  return x != null && y != null && Math.abs(x - y) > 0.05;
}

/** Pure. The EU size StockX prints under the product name on its /buy page ("Taille :" then "EU 41 1/3"). */
export function checkoutPageSizeEu(body: string): string | null {
  const m = String(body ?? "").match(/(?:^|\n)[^\S\n]*(?:Taille|Size|Größe|Grösse|Taglia)\s*[:：]\s*EU\s+([^\n|]+)/i);
  const size = m?.[1]?.trim() ?? "";
  return euSizeNumber(size) != null ? size : null;
}

export type KickdbSizeVerdict =
  | { kind: "exact"; us: string }
  /** EU-only chart (Moon Boot "39/41"): no US label exists, pick the EU tile itself. */
  | { kind: "eu_only"; eu: string }
  /** The product has an EU chart but not this size, or its label is not a StockX token (kids "US 6"). */
  | { kind: "no_match"; detail: string }
  /** No EU label on any variant (apparel, old rows): the brand chart may convert. */
  | { kind: "no_eu_chart" };

const euKey = (raw: string | null | undefined) => normalizeEuLabel(String(raw ?? "")).replace(/\s+/g, "").toLowerCase();

/**
 * Pure. The ordered EU size read on the product's own StockX chart (KickDB variants of the exact
 * product). Shopify variant titles are written from these same labels, so EU→EU is exact; a brand
 * chart is only a fallback for products without any EU label.
 */
export function sizeVerdictFromVariants(
  variants: Array<{ sizeEu: string | null; sizeUs: string | null }>,
  sizeEU: string
): KickdbSizeVerdict {
  const eu = euKey(sizeEU);
  // The Shopify label is already a StockX kids token (#7979 Saucony GS "7Y"): nothing to convert.
  const kidsToken = eu.match(/^(?:us)?(\d{1,2}(?:\.5)?)([yct])$/);
  if (kidsToken) return { kind: "exact", us: `${kidsToken[1]}${kidsToken[2]!.toUpperCase()}` };
  const withEu = variants.filter((v) => euKey(v.sizeEu));
  if (!eu || !withEu.length) return { kind: "no_eu_chart" };
  // Some KickDB rows carry US numbers in the EU column (NB 9060, On Cloudtilt: 4…15): not an EU chart.
  const numeric = withEu.map((v) => Number(euKey(v.sizeEu).replace(/[^0-9.]/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
  const usNumbersChart = numeric.length === withEu.length && Math.max(...numeric) < 16;
  if (usNumbersChart && Number(eu) >= 16) return { kind: "no_eu_chart" };
  const hits = withEu.filter((v) => euKey(v.sizeEu) === eu);
  // Same US-numbers chart, and the Shopify label came from that column: it is a US size the
  // KickDB rows simply lack (#8175 361 Degrees "8.5" vs 5…13). The US path converts it.
  if (!hits.length && usNumbersChart && Number(eu) > 0 && Number(eu) < 16) return { kind: "no_eu_chart" };
  // Letter size: the US label carries the same letter, whether the row has the EU label too (#8299 FOG
  // hoodie "US S" / "S", refused 20 times) or lacks it (#8225 FOG hoodie: M only as "US M").
  const usLetter = (us: string | null) => euKey(String(us ?? "").replace(/^US\s*/i, ""));
  if (
    /^(?:x{0,3}s|m|x{0,3}l)$/.test(eu) &&
    (hits.length ? hits.every((h) => usLetter(h.sizeUs) === eu) : variants.some((x) => usLetter(x.sizeUs) === eu))
  ) {
    return { kind: "exact", us: eu.toUpperCase() };
  }
  if (!hits.length) {
    const sizes = [...new Set(withEu.map((v) => normalizeEuLabel(String(v.sizeEu))))].slice(0, 12).join(",");
    return { kind: "no_match", detail: `EU ${normalizeEuLabel(sizeEU)} not on the StockX chart of this product (${sizes})` };
  }
  // Apparel numbered sizes (Yeezy Gap 1/2/3): "EU 3" = "US 3", same token.
  const token = (us: string | null) =>
    stockxSizeQueryFromKickdbLabel(us) ?? (/^\d$/.test(eu) && new RegExp(`^US\\s*${eu}$`, "i").test(String(us ?? "").trim()) ? eu : null);
  const tokens = new Set(hits.map((v) => token(v.sizeUs)).filter((t): t is string => Boolean(t)));
  if (tokens.size === 1) return { kind: "exact", us: [...tokens][0]! };
  if (!tokens.size && hits.every((h) => !String(h.sizeUs ?? "").trim())) {
    return { kind: "eu_only", eu: normalizeEuLabel(String(hits[0]!.sizeEu)) };
  }
  // Plain "US 13" is ambiguous only on kids charts, and no kids chart reaches EU 41 (#8236 NB 9060 EU 47.5, #8357 the same
  // shoe in 39.5): on a chart that does, the gender-aware brand chart and the EU tile pick the size.
  if (!tokens.size && Number(eu) >= 16 && withEu.some((v) => parseFloat(normalizeEuLabel(String(v.sizeEu))) >= 41) && hits.every((h) => /^US\s*\d{1,2}(?:\.5)?$/i.test(String(h.sizeUs ?? "").trim()))) {
    return { kind: "eu_only", eu: normalizeEuLabel(String(hits[0]!.sizeEu)) };
  }
  return {
    kind: "no_match",
    detail: `EU ${normalizeEuLabel(sizeEU)} maps to ${tokens.size ? [...tokens].join("/") : hits.map((h) => h.sizeUs).join("/")} on StockX: no single size token`,
  };
}

export async function kickdbSizeVerdict(slug: string, sizeEU: string): Promise<KickdbSizeVerdict> {
  if (!slug) return { kind: "no_eu_chart" };
  const variants = await prisma.kickDBVariant.findMany({
    where: { product: { urlKey: slug } },
    select: { sizeEu: true, sizeUs: true },
    take: 120,
  });
  return sizeVerdictFromVariants(variants, sizeEU);
}

/**
 * EU → StockX `?size=` token from the product's own KickDB variants (exact EU label on the
 * exact slug). Used when the brand chart has no entry (e.g. Alexander McQueen women's:
 * EU 38 = "US W 8" → "8W"). Null when there is no exact variant: never guess a size.
 */
export async function sizeUsFromKickdb(slug: string, sizeEU: string): Promise<string | null> {
  const eu = normalizeEuLabel(sizeEU);
  if (!slug || !eu) return null;
  const rows = await prisma.kickDBVariant.findMany({
    where: { sizeEu: eu, product: { urlKey: slug } },
    select: { sizeUs: true },
    take: 3,
  });
  const tokens = new Set(rows.map((r) => stockxSizeQueryFromKickdbLabel(r.sizeUs)).filter((t): t is string => Boolean(t)));
  // Several rows must agree; ambiguity = no answer.
  return tokens.size === 1 ? [...tokens][0] : null;
}
