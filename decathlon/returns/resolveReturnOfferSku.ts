/** Mirakl return lines often carry shop/product ids; STX_ lives on `DecathlonOrderLine.offerSku`. */
export function resolveDecathlonReturnOfferSku(row: {
  offerSku?: string | null;
  productId?: string | null;
  orderLine?: { offerSku?: string | null } | null;
}): string | null {
  const lineSku = row.orderLine?.offerSku?.trim() ?? null;
  const rowSku = row.offerSku?.trim() ?? null;
  const productId = row.productId?.trim() ?? null;
  const isStx = (s: string | null) => Boolean(s && s.toLowerCase().startsWith("stx_"));
  if (isStx(lineSku)) return lineSku;
  if (isStx(rowSku)) return rowSku;
  if (isStx(productId)) return productId;
  return lineSku ?? rowSku ?? productId ?? null;
}
