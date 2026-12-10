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
