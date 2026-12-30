/**
 * Does the shop say what StockX says? Whole pages drawn at random, every size of them.
 *
 * The first control starts from our records, so it could not see a size without one: 207 of ~8,270 sizes on sale were
 * sold out on StockX on 2026-12-30 (Saint Laurent Bump 42, #8265), and nothing had said so. This one starts from the
 * page, as a customer does. Two questions, because both have failed: does the page follow our base, and does our base
 * follow StockX?
 */
import { pickShopifyVariantBySize, sizesContradict, stockxSizeName } from "@/shopify/stx/syncShopifyStxPrices";
import type { NtfyMessage } from "@/lib/notify/ntfy";

export type ShopSize = { id: string; title: string | null; barcode: string | null; price: number; onSale: boolean; ours: boolean; usSize?: { value: string | null } | null };
export type StockxSize = {
  id: string;
  gtins: string[];
  sizeEu: string | null;
  sizeUs: string | null;
  stock: number;
  /** What the shop should ask; null: cannot be computed. */
  price: number | null;
  /** Fixed by a person. */
  locked: boolean;
  /** Minutes since the last change on our side: the shop follows every 10 to 30 min. */
  ageMin: number;
};
export type FaultKind = "sold_out" | "price" | "unknown" | "off" | "missing";
export type Fault = { kind: FaultKind; page: string; size: string | null; shop: number | null; stockx: number | null };
export type PageCheck = { onSale: number; right: number; moving: number; faults: Fault[] };

/** A change younger than this is still on its way to the shop. */
export const MOVING_MIN = 45;
const CENT = 0.005;

/** Pure: one page. `linked`: StockX size recorded for each size of the page. */
export function checkPage(page: string, sizes: readonly ShopSize[], stockx: readonly StockxSize[], linked: ReadonlyMap<string, string>): PageCheck {
  const out: PageCheck = { onSale: 0, right: 0, moving: 0, faults: [] };
  const byId = new Map(stockx.map((s) => [s.id, s]));
  const byCode = new Map(stockx.flatMap((s) => s.gtins.map((g) => [g, s] as const)));
  const used = new Set<StockxSize>();
  const of = new Map<string, StockxSize>();
  const tie = (v: ShopSize, s: StockxSize | undefined) => {
    if (!s || used.has(s) || of.has(v.id)) return;
    used.add(s);
    of.set(v.id, s);
  };
  // By name first, without our records: a wrong record is one of the errors to find.
  for (const s of stockx) {
    const hit = pickShopifyVariantBySize([...sizes], s.sizeEu, s.sizeUs);
    if (hit) tie(hit, s);
  }
  const agrees = (v: ShopSize, s: StockxSize | undefined) => (s && !sizesContradict(stockxSizeName(s), v.title) ? s : undefined);
  for (const v of sizes) if (v.barcode) tie(v, agrees(v, byCode.get(v.barcode)));
  for (const v of sizes) tie(v, agrees(v, byId.get(linked.get(v.id) ?? "")));
  for (const v of sizes) {
    if (v.ours) continue;
    const s = of.get(v.id);
    if (s?.locked) continue;
    if (v.onSale) out.onSale += 1;
    const kind: FaultKind | null = !s
      ? v.onSale ? "unknown" : null
      : s.stock <= 0
        ? v.onSale ? "sold_out" : null
        : !v.onSale
          ? "off"
          : s.price != null && Math.abs(v.price - s.price) >= CENT
            ? "price"
            : null;
    if (!kind) out.right += v.onSale ? 1 : 0;
    else if (s && s.ageMin < MOVING_MIN) out.moving += 1;
    else out.faults.push({ kind, page, size: v.title, shop: v.onSale ? v.price : null, stockx: s && s.stock > 0 ? s.price : null });
  }
  for (const s of stockx) if (!used.has(s) && s.stock > 0) out.faults.push({ kind: "missing", page, size: s.sizeEu ?? s.sizeUs, shop: null, stockx: s.price });
  return out;
}

export type ShopExactness = { pages: number; onSale: number; right: number; moving: number; faults: Fault[]; readLate: { checked: number; wrong: number } };

export function addUp(checks: readonly PageCheck[], readLate: ShopExactness["readLate"]): ShopExactness {
  const sum = (f: (c: PageCheck) => number) => checks.reduce((a, c) => a + f(c), 0);
  return { pages: checks.length, onSale: sum((c) => c.onSale), right: sum((c) => c.right), moving: sum((c) => c.moving), faults: checks.flatMap((c) => c.faults), readLate };
}

const count = (e: ShopExactness, kind: FaultKind) => e.faults.filter((f) => f.kind === kind).length;
/** Wrong for the customer: on sale without a seller, or at another price. A size we do not offer is a sale missed, not an error. */
export const wrongOnSale = (e: ShopExactness): number => count(e, "sold_out") + count(e, "unknown") + count(e, "price");
const pct = (n: number, d: number) => (d > 0 ? Math.round((1000 * n) / d) / 10 : 0);

export function exactnessLine(e: ShopExactness): string {
  return (
    `${e.pages} pages, ${e.onSale} sizes on sale: ${pct(e.right, e.onSale)} % right, ${pct(e.moving, e.onSale)} % moving; ` +
    `sold out ${count(e, "sold_out")}, not at StockX ${count(e, "unknown")}, price ${count(e, "price")}, switched off ${count(e, "off")}, missing from the page ${count(e, "missing")}; ` +
    `our base against StockX now: ${e.readLate.wrong} of ${e.readLate.checked} sizes differ`
  );
}

/** Pure: a defect, or the time a change takes to arrive? */
export function exactnessMessage(e: ShopExactness): NtfyMessage | null {
  const lines: string[] = [];
  const wrong = wrongOnSale(e);
  if (e.onSale >= 500 && wrong / e.onSale >= 0.02) {
    lines.push(`Boutique : ${wrong} tailles fausses sur ${e.onSale} contrôlées (${count(e, "sold_out") + count(e, "unknown")} en vente sans vendeur StockX, ${count(e, "price")} au mauvais prix).`);
    for (const f of e.faults.filter((x) => x.kind === "sold_out" || x.kind === "price").slice(0, 3)) lines.push(`• ${f.page.slice(0, 44)} ${f.size ?? ""} : ${f.shop} CHF${f.stockx != null ? `, devrait être ${f.stockx}` : ", épuisée"}`);
  }
  if (e.readLate.checked >= 150 && e.readLate.wrong / e.readLate.checked >= 0.15) {
    lines.push(`Prix StockX lus en retard : ${e.readLate.wrong} tailles sur ${e.readLate.checked} ont changé chez eux et pas chez nous.`);
  }
  if (!lines.length) return null;
  return { title: "La boutique ne suit plus StockX", message: lines.join("\n"), priority: "high", tags: ["mag"], dedupeKey: "price-guard:exact", dedupeTtlMs: 20 * 3_600_000 };
}
