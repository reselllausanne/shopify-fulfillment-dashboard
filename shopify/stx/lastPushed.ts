/**
 * What the last Shopify push contained, kept on ChannelListingState: the price
 * in `lastPushedPrice`, the express option in `metadataJson.expressPrice`
 * (null = removed, absent = never recorded, so it must be pushed again).
 */
export function readLastPushedExpress(metadata: unknown): number | null | undefined {
  if (!metadata || typeof metadata !== "object" || !("expressPrice" in metadata)) return undefined;
  const raw = (metadata as { expressPrice: unknown }).expressPrice;
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function shopifyPushMetadata(expressPrice: number | null): { expressPrice: number | null } {
  return { expressPrice };
}

export function sameShopifyPush(
  last: { price: number | null; express: number | null | undefined },
  next: { normalSell: number | null; expressSell: number | null }
): boolean {
  if (next.normalSell == null || last.price == null) return false;
  if (Math.abs(last.price - next.normalSell) >= 0.005) return false;
  if (last.express === undefined) return false;
  if (last.express === null || next.expressSell === null) return last.express === next.expressSell;
  return Math.abs(last.express - next.expressSell) < 0.005;
}
