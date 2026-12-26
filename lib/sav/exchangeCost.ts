import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { isStockxAutoBuyExcluded, precheckStockxBuyability } from "@/lib/stockxAutoCheckout/precheckAvailability";
import { fetchGoatProducts, goatAllInChf, goatAskIn, goatCostModelFromEnv, goatStyleId, pickGoatProduct, type GoatCostModel, type GoatProduct } from "@/lib/stockxBuyer/goatWatch";
import { loadOwnedStockIndex, ownedStockBlocks } from "@/lib/stockxBuyer/ownedStock";
import type { PurchaseCost } from "@/shopify/returns/exchangeOffer";

/**
 * What each size of an exchange really costs us, on StockX and on GOAT, before the SAV says a price to the customer
 * (Théo, 2026-12-26). The price on the site follows StockX plus our margin: a 43 at +282 on the site cost about 206 on
 * GOAT, for a pair paid 176. StockX from our own table (no network), GOAT with two calls for the whole article, kept
 * six hours. Read only, and never in the way: anything that fails means « cost unknown », and the usual rule applies.
 */

export type SizeToPrice = { variantId: string; sku: string | null; barcode?: string | null; size: string | null; price: number | null; available?: boolean };

/** Dearer than our own price by more than the loss the buyer accepts: nobody buys it there. */
const MAX_OVER_SITE_PRICE = 1.1;

/** Pure: where to buy, by the thresholds of the buyer's own GOAT alert. Null when neither place has it. */
export function choosePurchase(input: { sitePrice: number; stockxChf: number | null; goatChf: number | null; url: string | null; model: GoatCostModel }): PurchaseCost | null {
  const limit = input.sitePrice * MAX_OVER_SITE_PRICE;
  const usable = (n: number | null) => (n !== null && n > 0 && n <= limit ? Math.round(n * 100) / 100 : null);
  const stockxChf = usable(input.stockxChf);
  const goatChf = usable(input.goatChf);
  if (stockxChf === null && goatChf === null) return null;
  const saving = stockxChf !== null && goatChf !== null ? stockxChf - goatChf : 0;
  const goat = goatChf !== null && (stockxChf === null || (saving >= input.model.minSavingChf && saving / stockxChf >= input.model.minSavingPct));
  return goat ? { source: "GOAT", chf: goatChf!, stockxChf, goatChf, url: input.url } : { source: "StockX", chf: stockxChf!, stockxChf, goatChf, url: null };
}

const GOAT_TTL_MS = 6 * 3600_000;
const GOAT_WAIT_MS = 6000;
const goatCache = new Map<string, { at: number; product: GoatProduct | null }>();

async function goatProduct(styleId: string, now: number): Promise<GoatProduct | null> {
  const hit = goatCache.get(styleId);
  if (hit && now - hit.at < GOAT_TTL_MS) return hit.product;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("GOAT too slow")), GOAT_WAIT_MS);
  });
  try {
    const product = pickGoatProduct(await Promise.race([fetchGoatProducts(styleId), late]), styleId);
    if (goatCache.size > 500) goatCache.clear();
    goatCache.set(styleId, { at: now, product });
    return product;
  } finally {
    clearTimeout(timer);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

/** The maker's reference: from the shop's SKU, or from the StockX row of the barcode when the SKU is an id of ours. */
async function styleIdOf(sizes: SizeToPrice[]): Promise<string | null> {
  for (const s of sizes) {
    const sku = String(s.sku ?? "").trim();
    if (!sku || UUID.test(sku)) continue;
    const bare = s.size && sku.endsWith(`-${s.size}`) ? sku.slice(0, -(s.size.length + 1)) : sku;
    const style = goatStyleId(bare).split("/")[0].trim();
    if (style.length >= 5) return style;
  }
  const gtins = sizes.map((s) => String(s.barcode ?? "").trim()).filter(Boolean);
  if (!gtins.length) return null;
  const row = await prisma.supplierVariant.findFirst({ where: { gtin: { in: gtins }, supplierVariantId: { startsWith: "stx_" } }, select: { supplierSku: true } });
  return String(row?.supplierSku ?? "").split("/")[0].trim() || null;
}

const soft = async <T>(what: string, run: () => Promise<T | null>): Promise<T | null> => {
  try {
    return await run();
  } catch (err) {
    console.warn("[sav-exchange] cost", what, err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : String(err));
    return null;
  }
};

/**
 * The sizes of one article, by variant id. Left out: a size neither place has, one not for sale on the site, and what
 * we hold ourselves (Essentials, Alo…): it leaves from our shelves, there is nothing to buy.
 */
export async function purchaseCosts(article: { title: string | null; slug?: string | null }, sizes: SizeToPrice[], now: number = Date.now()): Promise<Map<string, PurchaseCost>> {
  const out = new Map<string, PurchaseCost>();
  const owned = await soft("own stock", loadOwnedStockIndex);
  const ours = (s: SizeToPrice) => isStockxAutoBuyExcluded({ title: article.title, sku: s.sku }).excluded || Boolean(owned && ownedStockBlocks(owned, { gtin: s.barcode, sku: s.sku }));
  const wanted = sizes.filter((s) => s.available !== false && s.size && s.price !== null && s.price > 0 && !ours(s));
  if (!wanted.length) return out;
  const model = goatCostModelFromEnv();
  const styleId = await soft("reference", () => styleIdOf(wanted));
  const goat = styleId ? soft("goat", () => goatProduct(styleId, now)) : Promise.resolve(null);
  const stockx = new Map<string, number | null>();
  for (let i = 0; i < wanted.length; i += 6) {
    await Promise.all(
      wanted.slice(i, i + 6).map(async (s) => {
        const found = await soft("stockx", async () => (await precheckStockxBuyability({ line: { sku: s.sku ?? "", gtin: s.barcode ?? null, sizeEU: s.size!, title: article.title, saleChf: s.price }, desiredLane: "STANDARD" })).expectedBuyChf);
        stockx.set(s.variantId, found);
      })
    );
  }
  const product = await goat;
  for (const s of wanted) {
    const ask = product ? goatAskIn(product, { styleId: styleId!, sizeEU: s.size!, title: article.title, slug: article.slug }) : null;
    const cost = choosePurchase({
      sitePrice: s.price!,
      stockxChf: stockx.get(s.variantId) ?? null,
      goatChf: ask?.kind === "ask" ? goatAllInChf(ask.askUsd, model) : null,
      url: ask?.kind === "ask" ? ask.url : null,
      model,
    });
    if (cost) out.set(s.variantId, cost);
  }
  return out;
}

const VARIANT_TO_PRICE = /* GraphQL */ `
  query ExchangeVariantToPrice($id: ID!) {
    productVariant(id: $id) { id sku barcode price title selectedOptions { value } product { title handle } }
  }
`;

/** One size, read again on the server when the exchange is recorded: what is kept on the file never comes from the screen. */
export async function purchaseCostOf(variantId: string): Promise<PurchaseCost | null> {
  return soft("variant", async () => {
    const res = await shopifyGraphQL<{ productVariant?: { id: string; sku: string | null; barcode: string | null; price: string | null; title: string | null; selectedOptions?: { value: string }[]; product?: { title: string; handle: string } | null } | null }>(VARIANT_TO_PRICE, { id: variantId });
    const v = res.data?.productVariant;
    if (!v) return null;
    const size = (v.selectedOptions ?? []).map((o) => o.value).filter(Boolean).join(" / ") || v.title;
    return (await purchaseCosts({ title: v.product?.title ?? null, slug: v.product?.handle ?? null }, [{ variantId: v.id, sku: v.sku, barcode: v.barcode, size, price: Number(v.price) || null }])).get(v.id) ?? null;
  });
}
