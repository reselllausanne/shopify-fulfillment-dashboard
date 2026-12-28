/**
 * A stand-in: a `ner:` row a job (removed on 28.12.2026) made from one of our own pairs, at the site price without VAT.
 * Nothing makes them any more; the hourly check (lib/warehouseChannelStock/galaxusReadBack) still looks for them. It is
 * not an offer of the partner NER, whose prices are whole francs (none of the 1.56 million in stock had centimes on
 * 28.12.2026), while site price / 1.081 has centimes. PURE.
 */
export function isStandIn(row: { supplierVariantId: string | null | undefined; price: unknown }): boolean {
  if (!/^ner:/i.test(String(row.supplierVariantId ?? ""))) return false;
  const price = Number(row.price);
  return Number.isFinite(price) && price > 0 && Math.abs(price - Math.round(price)) > 0.001;
}
