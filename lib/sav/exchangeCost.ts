import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { isStockxAutoBuyExcluded, precheckStockxBuyability } from "@/lib/stockxAutoCheckout/precheckAvailability";
import { fetchGoatLiveAsks, fetchGoatProducts, goatAllInChf, goatCostModel, goatStyleId, normGoatSize, normSku, type GoatCostModel, type GoatProduct } from "@/lib/stockxBuyer/goatWatch";
import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";
import { SAME_PRICE_BELOW, worthGoat, type PurchaseCost } from "@/shopify/returns/exchangeOffer";

/**
 * What each size of an exchange really costs us, on StockX and on GOAT, before the SAV says a price to the customer
 * (Théo, 2026-12-26). The price on the site follows StockX plus our margin: a 43 at +282 on the site cost about 206 on
 * GOAT, for a pair paid 176. Read only, and never in the way: anything that fails means « cost unknown », and the
 * usual rule applies.
 *
 * StockX: our own table, no network, every size. GOAT (through pckt.sh, slow at times): only the size the SAV picked,
 * and only when StockX has none or is far dearer than what the customer paid (worthGoat). It is announced to a
 * customer, so it must be right or not said at all:
 * - the very same reference (no lookalike), found once and kept a day;
 * - the ask read on GOAT at that moment for Switzerland, new pair and good box only, kept ten minutes;
 * - the US size StockX gives for the barcode of our variant, same EU size, same men / women / kids sizing;
 * - no answer from GOAT is said (`goatDown`): never a price that passes for the best one when half was not read;
 * - the dollar of the day, shipping, VAT and import fee on top (goatAllInChf).
 */

export type SizeToPrice = { variantId: string; sku: string | null; barcode?: string | null; size: string | null; price: number | null; available?: boolean };

/** Dearer than our own price by more than the loss the buyer accepts: nobody buys it there. */
const MAX_OVER_SITE_PRICE = 1.1;

/**
 * Pure: where to buy. A person has to buy on GOAT, StockX is automatic: GOAT only when StockX has none, or when it
 * saves enough (thresholds of the buyer's GOAT alert) and the customer would otherwise have something to pay.
 */
export function choosePurchase(input: { sitePrice: number; paid?: number | null; stockxChf: number | null; goatChf: number | null; url: string | null; usd?: number | null; sizeUs?: string | null; model: GoatCostModel }): PurchaseCost | null {
  const limit = input.sitePrice * MAX_OVER_SITE_PRICE;
  const usable = (n: number | null) => (n !== null && n > 0 && n <= limit ? Math.round(n * 100) / 100 : null);
  const stockxChf = usable(input.stockxChf);
  const goatChf = usable(input.goatChf);
  if (stockxChf === null && goatChf === null) return null;
  const saving = stockxChf !== null && goatChf !== null ? stockxChf - goatChf : 0;
  const stockxIsFine = stockxChf !== null && input.paid != null && stockxChf - input.paid < SAME_PRICE_BELOW;
  const goat = goatChf !== null && (stockxChf === null || (!stockxIsFine && saving >= input.model.minSavingChf && saving / stockxChf >= input.model.minSavingPct));
  return goat
    ? { source: "GOAT", chf: goatChf!, stockxChf, goatChf, url: input.url, usd: input.usd ?? null, sizeUs: input.sizeUs ?? null }
    : { source: "StockX", chf: stockxChf!, stockxChf, goatChf, url: null };
}

const PRODUCT_TTL_MS = 24 * 3600_000;
const ASKS_TTL_MS = 10 * 60_000;
/** Their search answers in 0.1 to 9 s (measured 2026-12-26). Longer: we stop waiting, it goes on and serves the retry. */
const GOAT_WAIT_MS = 9000;
type Kept<T> = { name: string; ttl: number; values: Map<string, { at: number; value: T }>; running: Map<string, Promise<T>> };
const products: Kept<GoatProduct | null> = { name: "product", ttl: PRODUCT_TTL_MS, values: new Map(), running: new Map() };
const liveAsks: Kept<Map<string, number>> = { name: "asks", ttl: ASKS_TTL_MS, values: new Map(), running: new Map() };

async function keep<T>(kept: Kept<T>, key: string, now: number, load: () => Promise<T>): Promise<T> {
  const hit = kept.values.get(key);
  if (hit && now - hit.at < kept.ttl) return hit.value;
  let run = kept.running.get(key);
  if (!run) {
    run = load()
      .then((value) => {
        if (kept.values.size > 500) kept.values.clear();
        kept.values.set(key, { at: now, value });
        return value;
      })
      .finally(() => kept.running.delete(key));
    run.catch(() => undefined);
    kept.running.set(key, run);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`GOAT too slow (${kept.name})`)), GOAT_WAIT_MS);
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Pure: the product of exactly this reference. GOAT can hold several, "HF2881-302 / HF2882-302", like us. */
export function sameReference(rows: GoatProduct[], styleId: string): GoatProduct | null {
  const refs = (v: string | null | undefined) => String(v ?? "").split("/").map(normSku).filter((x) => x.length >= 5);
  const want = new Set(refs(styleId));
  return rows.find((r) => refs(r.sku).some((x) => want.has(x))) ?? null;
}

async function goatOf(styleId: string, now: number): Promise<{ product: GoatProduct; asks: Map<string, number> } | null> {
  const first = styleId.split("/")[0].trim();
  const product = await keep(products, styleId, now, async () => sameReference(await fetchGoatProducts(first), styleId));
  if (product?.id == null) return null;
  return { product, asks: await keep(liveAsks, String(product.id), now, () => fetchGoatLiveAsks(product.id!)) };
}

const gtinKey = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");
const euKey = (v: string | null | undefined) => String(v ?? "").toLowerCase().replace(/^eu\s*/, "").replace(/\s+/g, " ").trim();

/** Pure: "m 9.5", "w 8", "7Y" → the size, and who it is made for. */
export function stockxUsSize(raw: string | null | undefined): { size: string; gender: "men" | "women" | "youth" } | null {
  const t = String(raw ?? "").trim().toLowerCase().replace(/^us\s*/, "");
  const size = normGoatSize(t.replace(/^[mw]\s+/, ""));
  if (!/^\d+(\.\d)?$/.test(size)) return null;
  return { size, gender: /^w\s|w$/.test(t) ? "women" : /y$/.test(t) ? "youth" : "men" };
}

/** The US size StockX gives for each of our barcodes. Our EU size must be StockX's too, else the size is not trusted. */
async function usSizes(sizes: SizeToPrice[]): Promise<Map<string, NonNullable<ReturnType<typeof stockxUsSize>>>> {
  const out = new Map<string, NonNullable<ReturnType<typeof stockxUsSize>>>();
  const keys = [...new Set(sizes.map((s) => gtinKey(s.barcode)).filter((k) => k.length >= 8))];
  if (!keys.length) return out;
  const rows = await prisma.kickDBVariant.findMany({ where: { gtin: { in: keys.flatMap((k) => [k, k.padStart(12, "0"), k.padStart(13, "0"), k.padStart(14, "0")]) } }, select: { gtin: true, sizeUs: true, sizeEu: true } });
  for (const s of sizes) {
    const mine = rows.filter((r) => gtinKey(r.gtin) === gtinKey(s.barcode));
    const read = mine.filter((r) => !r.sizeEu || euKey(r.sizeEu) === euKey(s.size)).map((r) => stockxUsSize(r.sizeUs)).filter((x) => x !== null);
    // Two products behind one barcode that disagree: nobody knows which one it is.
    if (read.length && read.every((x) => x.size === read[0].size && x.gender === read[0].gender)) out.set(s.variantId, read[0]);
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** The maker's reference: from the shop's SKU, or from the StockX row of the barcode when the SKU is an id of ours. */
async function styleIdOf(sizes: SizeToPrice[]): Promise<string | null> {
  for (const s of sizes) {
    const sku = String(s.sku ?? "").trim();
    if (!sku || UUID.test(sku)) continue;
    const bare = s.size && sku.endsWith(`-${s.size}`) ? sku.slice(0, -(s.size.length + 1)) : sku;
    const style = goatStyleId(bare).trim();
    if (style.length >= 5) return style;
  }
  const gtins = sizes.map((s) => String(s.barcode ?? "").trim()).filter(Boolean);
  if (!gtins.length) return null;
  const row = await prisma.supplierVariant.findFirst({ where: { gtin: { in: gtins }, supplierVariantId: { startsWith: "stx_" } }, select: { supplierSku: true } });
  return String(row?.supplierSku ?? "").trim() || null;
}

const soft = async <T>(what: string, run: () => Promise<T | null>): Promise<T | null> => {
  try {
    return await run();
  } catch (err) {
    console.warn("[sav-exchange] cost", what, err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : String(err));
    return null;
  }
};

/** `dear`: the sizes GOAT is worth a look for. `goatDown`: it was asked and could not be read, a size may be cheaper there. */
export type CostLookup = { costs: Map<string, PurchaseCost>; dear: Set<string>; goatDown: boolean };

/**
 * The sizes of one article, by variant id. Left out: a size neither place has, one not for sale on the site, and what
 * we hold ourselves (Essentials, Alo…): it leaves from our shelves, there is nothing to buy.
 * `goat`: look on GOAT too for the dear ones. Off for a list of sizes, on for the one picked.
 */
export async function purchaseCosts(article: { title: string | null; paid?: number | null }, sizes: SizeToPrice[], { goat = false, now = Date.now() }: { goat?: boolean; now?: number } = {}): Promise<CostLookup> {
  const out = new Map<string, PurchaseCost>();
  const owned = await soft("own stock", loadOwnedStockIndex);
  const ours = (s: SizeToPrice) => isStockxAutoBuyExcluded({ title: article.title, sku: s.sku }).excluded || Boolean(owned && ownedStockBlocks(owned, { gtin: s.barcode, sku: s.sku }));
  const wanted = sizes.filter((s) => s.available !== false && s.size && s.price !== null && s.price > 0 && !ours(s));
  const dear = new Set<string>();
  let goatDown = false;
  if (!wanted.length) return { costs: out, dear, goatDown };
  const stockx = new Map<string, number | null>();
  for (let i = 0; i < wanted.length; i += 6) {
    await Promise.all(
      wanted.slice(i, i + 6).map(async (s) => {
        const found = await soft("stockx", async () => (await precheckStockxBuyability({ line: { sku: s.sku ?? "", gtin: s.barcode ?? null, sizeEU: s.size!, title: article.title, saleChf: s.price }, desiredLane: "STANDARD" })).expectedBuyChf);
        stockx.set(s.variantId, found);
      })
    );
  }
  for (const s of wanted) {
    const chf = stockx.get(s.variantId) ?? null;
    if (worthGoat(article.paid, s.price, chf !== null && chf <= s.price! * MAX_OVER_SITE_PRICE ? chf : null)) dear.add(s.variantId);
  }
  const model = await goatCostModel();
  let us: Awaited<ReturnType<typeof usSizes>> | null = null;
  let found: Awaited<ReturnType<typeof goatOf>> = null;
  if (goat && dear.size) {
    const sought = wanted.filter((s) => dear.has(s.variantId));
    try {
      const [styleId, read] = await Promise.all([styleIdOf(sought), usSizes(sought)]);
      us = read;
      if (styleId && us.size) found = await goatOf(styleId, now);
    } catch (err) {
      goatDown = true;
      console.warn("[sav-exchange] cost goat", err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : String(err));
    }
  }
  const goatGender = String(found?.product.gender ?? "").toLowerCase();
  for (const s of wanted) {
    const size = us?.get(s.variantId) ?? null;
    // GOAT's men / women / kids when it says it: the same number is another shoe on the other chart.
    const usd = found && size && (!goatGender || goatGender === "unisex" || goatGender === size.gender) ? (found.asks.get(size.size) ?? null) : null;
    const cost = choosePurchase({
      sitePrice: s.price!,
      paid: article.paid,
      stockxChf: stockx.get(s.variantId) ?? null,
      goatChf: usd !== null ? goatAllInChf(usd, model) : null,
      url: found?.product.url ?? null,
      usd,
      sizeUs: size?.size ?? null,
      model,
    });
    if (cost) out.set(s.variantId, cost);
  }
  return { costs: out, dear, goatDown };
}

const VARIANT_TO_PRICE = /* GraphQL */ `
  query ExchangeVariantToPrice($id: ID!) {
    productVariant(id: $id) { id sku barcode price title selectedOptions { value } product { title } }
  }
`;

/** The size the SAV picked, GOAT included when it is worth a look. `goatDown`: GOAT did not answer, ask again. */
export async function pickedSizeCost(variantId: string, paid: number | null): Promise<{ cost: PurchaseCost | null; goatDown: boolean }> {
  const read = await soft("variant", async () => {
    const res = await shopifyGraphQL<{ productVariant?: { id: string; sku: string | null; barcode: string | null; price: string | null; title: string | null; selectedOptions?: { value: string }[]; product?: { title: string } | null } | null }>(VARIANT_TO_PRICE, { id: variantId });
    const v = res.data?.productVariant;
    if (!v) return null;
    const size = (v.selectedOptions ?? []).map((o) => o.value).filter(Boolean).join(" / ") || v.title;
    const { costs, goatDown } = await purchaseCosts({ title: v.product?.title ?? null, paid }, [{ variantId: v.id, sku: v.sku, barcode: v.barcode, size, price: Number(v.price) || null }], { goat: true });
    return { cost: costs.get(v.id) ?? null, goatDown };
  });
  return read ?? { cost: null, goatDown: true };
}

/** The same, read again on the server when the exchange is recorded: what is kept on the file never comes from the screen. */
export async function purchaseCostOf(variantId: string, paid: number | null = null): Promise<PurchaseCost | null> {
  return (await pickedSizeCost(variantId, paid)).cost;
}
