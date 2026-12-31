import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { withCatalogImages } from "@/lib/orderbook/images";
import { formatSwissPostLabel, normalizeReturnLabelDigits } from "@/decathlon/returns/receipt/mapReturn";
import { suggestedRefund } from "@/shopify/returns/opsReturnFlow";
import { availableActions, classifyReturnForCleanup, countOpenByOrder, ENDED_ON_SHOPIFY } from "@/shopify/returns/savCleanup";
import { maybeAutoSyncShopifyReturnStatuses } from "@/shopify/returns/syncReturnStatuses";
import { returnParcelPosts, type ReturnParcelPost } from "@/shopify/returns/returnParcelPost";
import { isUndeliverableReturn } from "@/lib/outboundTracking/rules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIVE = ["pending_receipt", "failed", "inspecting", "inspected", "refunding"];
const DONE = ["completed", "rejected", "canceled"];
/** Ended on Shopify, still open here: only the SAV closes them (« À remettre à plat »). */
const FLAT = [...ENDED_ON_SHOPIFY];
const DONE_WINDOW_DAYS = 45;
const STALE_DAYS = 30;

function serialize(row: any, openOrders?: Map<string, number>) {
  const raw = (row.rawJson as any) || {};
  const s = suggestedRefund(row);
  const ageDays = (Date.now() - new Date(row.createdAt).getTime()) / 86_400_000;
  return {
    id: row.id,
    returnName: raw?.return?.name ?? null,
    orderName: raw?.order?.name ?? row.externalOrderId,
    customerEmail: raw?.order?.email ?? null,
    productTitle: row.productTitle,
    sku: row.sku,
    quantity: row.quantity,
    lineItems: (Array.isArray(raw.lineItems) ? raw.lineItems : []).map((l: any) => ({
      gtin: l?.gtin ? String(l.gtin) : null,
      title: l?.title ?? null,
      variantTitle: l?.variantTitle ?? null,
      sku: l?.sku ?? null,
      quantity: l?.quantity ?? 1,
      unitAmount: l?.unitAmount ?? null,
    })),
    reason: row.returnReasonLabel ?? row.returnReasonCode,
    tracking: row.returnLabelNumber ?? raw?.reverseDelivery?.trackingNumber ?? null,
    trackingUrl: raw?.reverseDelivery?.trackingUrl ?? null,
    labelUrl: raw?.reverseDelivery?.labelPublicFileUrl ?? raw?.generatedLabel?.url ?? null,
    localStatus: row.localStatus,
    shopifyStatus: row.miraklStatus,
    createdAt: row.createdAt,
    receivedAt: row.receivedAt,
    completedAt: row.completedAt,
    currency: row.currency ?? "CHF",
    gross: s.gross,
    fee: s.fee,
    suggestedRefund: s.net,
    inspection: raw.opsInspection ?? null,
    refund: raw.opsRefund ?? (raw.storeCredit ? { method: "store_credit", amount: raw.storeCredit.amount, legacy: true } : null),
    refusal: raw.opsRefusal ?? (row.localStatus === "rejected" ? { reason: row.staffNote } : null),
    failureMessage: row.failureMessage,
    stale: row.localStatus === "pending_receipt" && ageDays > STALE_DAYS,
    platform: String(row.platform ?? "shopify"),
    /** A parcel we sent that came back undelivered (lib/outboundTracking): no marketplace return behind it. */
    undeliverable: isUndeliverableReturn(row),
    channel: (raw.channel as string | undefined) ?? null,
    /** Why it needs to be put flat, in plain French; empty when it is fine. */
    cleanup: classifyReturnForCleanup(row, new Date(), openOrders),
    savActions: availableActions(row),
    savCleanup: (raw.savCleanup ?? null) as { action: string; reason: string; by: string; at: string } | null,
    /** Pairs put back to stock at the control: how many the warehouse has to take in (labels, rack places). */
    intake: raw.opsInspection?.restocked && !["rejected", "canceled"].includes(row.localStatus)
      ? {
          expected: (Array.isArray(raw.lineItems) ? raw.lineItems : []).reduce((n: number, l: any) => n + Math.max(1, Math.trunc(Number(l?.quantity ?? 1) || 1)), 0),
          done: 0,
          skipped: Boolean(raw.warehouseIntake?.skipped),
        }
      : null,
  };
}

export type OpsReturnRow = ReturnType<typeof serialize> & { imageUrl?: string | null; imageFallbackUrl?: string | null; post?: ReturnParcelPost | null };

/** Awaited return parcels: where La Poste has them (arrived, on the way with its expected day, not handed over). */
async function withPost(rows: OpsReturnRow[]): Promise<OpsReturnRow[]> {
  const awaited = rows.filter((r) => r.tracking && (r.localStatus === "pending_receipt" || r.localStatus === "failed") && !r.receivedAt);
  if (!awaited.length) return rows;
  try {
    const posts = await returnParcelPosts(awaited.map((r) => r.tracking));
    return rows.map((r) => (r.tracking && posts.has(r.tracking) ? { ...r, post: posts.get(r.tracking)! } : r));
  } catch (err) {
    console.warn(`[OPS][RETURNS] La Poste: ${(err as Error)?.message ?? err}`);
    return rows;
  }
}

/** How many pairs of each return the warehouse already took in (one operation per pair, keyed by the return). */
async function withIntake(rows: OpsReturnRow[]): Promise<OpsReturnRow[]> {
  const ids = rows.filter((r) => r.intake && !r.intake.skipped).map((r) => r.id);
  if (!ids.length) return rows;
  try {
    const counts = await prisma.$queryRaw<{ id: string; n: bigint }[]>`
      SELECT split_part("opKey", ':', 2) AS "id", count(*) AS "n" FROM "WarehouseOperation"
      WHERE "kind" = 'RETURN_INTAKE' AND "status" = 'DONE' AND "opKey" LIKE 'return-intake:%' AND split_part("opKey", ':', 2) = ANY(${ids})
      GROUP BY 1`;
    const by = new Map(counts.map((c) => [c.id, Number(c.n)]));
    return rows.map((r) => (r.intake ? { ...r, intake: { ...r.intake, done: by.get(r.id) ?? 0 } } : r));
  } catch (err) {
    console.warn(`[OPS][RETURNS] warehouse intake: ${(err as Error)?.message ?? err}`);
    return rows;
  }
}

/** The article's picture: the one of the sold order line, else the catalogue's by style code. Never fails the list. */
async function withPictures(rows: ReturnType<typeof serialize>[]): Promise<OpsReturnRow[]> {
  const skuOf = (r: ReturnType<typeof serialize>): string | null => r.lineItems[0]?.sku ?? r.sku ?? null;
  const sold = new Map<string, string>();
  try {
    const skus = [...new Set(rows.map(skuOf).filter((s): s is string => Boolean(s)))];
    const matches = skus.length
      ? await prisma.orderMatch.findMany({ where: { shopifySku: { in: skus }, shopifyLineItemImageUrl: { not: null } }, select: { shopifySku: true, shopifyLineItemImageUrl: true } })
      : [];
    for (const m of matches) if (m.shopifySku && m.shopifyLineItemImageUrl) sold.set(m.shopifySku, m.shopifyLineItemImageUrl);
  } catch (err) {
    console.warn(`[OPS][RETURNS] line photos: ${(err as Error)?.message ?? err}`);
  }
  // The sold line's photo may be gone from Shopify (product replaced): the catalogue's is the fallback.
  const catalogue = await withCatalogImages(prisma, rows.map((r) => ({ imageUrl: null as string | null, gtin: null as string | null, sku: skuOf(r) })));
  return rows.map((r, i) => {
    const own = sold.get(skuOf(r) ?? "") ?? null;
    const cat = catalogue[i].imageUrl ?? null;
    return { ...r, imageUrl: own ?? cat, imageFallbackUrl: own && cat && cat !== own ? cat : null };
  });
}

// Shopify returns for the ops console: open ones, plus those finished recently.
// `?scan=<tracking or order>` finds one return from a parcel scan (any channel's file).
// `?scope=warehouse`: what the returns desk expects, every channel (the marketplace files waiting for their parcel too).
export async function GET(req: NextRequest) {
  try {
    const one = req.nextUrl.searchParams.get("id")?.trim();
    if (one) {
      const row = await prisma.marketplaceReturn.findUnique({ where: { id: one } });
      return NextResponse.json({ ok: true, rows: row ? [serialize(row)] : [] });
    }
    const scan = req.nextUrl.searchParams.get("scan")?.trim();
    if (scan) {
      const digits = normalizeReturnLabelDigits(scan);
      const dotted = digits ? formatSwissPostLabel(digits) : null;
      const order = scan.replace(/^#/, "");
      // By parcel number on every platform (a parcel of ours coming back may be a Galaxus or Decathlon one); by
      // order number on the shop only.
      const candidates = await prisma.marketplaceReturn.findMany({
        where: {
          OR: [
            { returnLabelNumber: scan },
            ...(dotted ? [{ returnLabelNumber: dotted }] : []),
            ...(/^\d{3,6}$/.test(order) ? [{ platform: "shopify", externalOrderId: `#${order}` }, { platform: "shopify", externalOrderId: order }] : []),
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 10,
      });
      let rows = candidates;
      if (!rows.length && digits && digits.length >= 10) {
        const pool = await prisma.marketplaceReturn.findMany({
          where: { returnLabelNumber: { not: null }, localStatus: { in: ACTIVE } },
          take: 500,
        });
        rows = pool.filter((r) => normalizeReturnLabelDigits(r.returnLabelNumber) === digits);
      }
      const active = rows.filter((r) => ACTIVE.includes(r.localStatus));
      return NextResponse.json({ ok: true, rows: await withPost(await withPictures((active.length ? active : rows).map((r) => serialize(r)))) });
    }

    // Shopify's closed / cancelled returns are reflected here by themselves, at most hourly (never blocks the list).
    void maybeAutoSyncShopifyReturnStatuses();
    const warehouse = req.nextUrl.searchParams.get("scope") === "warehouse";
    const since = new Date(Date.now() - DONE_WINDOW_DAYS * 86_400_000);
    const rows = await prisma.marketplaceReturn.findMany({
      where: {
        OR: [
          { platform: "shopify", localStatus: { in: [...ACTIVE, ...FLAT] } },
          { platform: "shopify", localStatus: { in: DONE }, completedAt: { gte: since } },
          // Other marketplaces: the desk expects their parcels like any other; the SAV console only sees the ones to put flat.
          { platform: { not: "shopify" }, localStatus: { in: warehouse ? ["pending_receipt", "failed", "inspecting", "inspected"] : ["pending_receipt", "failed"] } },
          // Refunded by itself right after the control (Decathlon): its pair may still have to be taken in.
          ...(warehouse ? [{ platform: { not: "shopify" }, localStatus: "completed", completedAt: { gte: since }, rawJson: { path: ["opsInspection", "restocked"], equals: true } }] : []),
        ],
      },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    const openOrders = countOpenByOrder(rows);
    const out = rows
      .map((r) => serialize(r, openOrders))
      .filter((r) => warehouse || r.platform === "shopify" || r.cleanup.length > 0 || r.undeliverable);
    return NextResponse.json({ ok: true, rows: await withIntake(await withPost(await withPictures(out))) });
  } catch (error) {
    console.error("[OPS][RETURNS][LIST]", error);
    return NextResponse.json({ ok: false, message: error instanceof Error ? error.message : "Erreur serveur" }, { status: 500 });
  }
}
