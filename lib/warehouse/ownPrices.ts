import { Prisma } from "@prisma/client";
import type { WarehouseConn, WarehouseDb } from "./db";
import { invalid, notFound } from "./errors";
import { runOperation, type OperationResult } from "./operations";
import { OWN_PRICING_SCOPE, applyPartnerPricing, listPricingRules, marketForItems, refreshAutoPrices, requireAdmin, setUnitPrice, type PartnerPricingLine } from "./pricing";
import { SYSTEM_ACTOR, type ActorContext } from "./types";
import { readCatalogPrices } from "./sales";

/**
 * Prices of OUR OWN pairs in the warehouse (ownerKind OWN): the stock bought on StockX and the customer returns,
 * sold from the shelves in 2 days. We are our own depositor here: no agreement, no commission.
 *
 * Without a price of ours, an own pair goes out at the catalogue price (what the channel feed publishes for the
 * elected offer of its barcode, usually the StockX-based price; read through the source the application plugs in). A price set here (one per model and size, every
 * own pair of the variant gets it) replaces that: it is the validated unit price the channel mirror and the choice
 * of the pair that sells already read (lib/warehouseChannelStock, lib/warehouse/pairChoice). Clearing it goes back
 * to the catalogue price. Nothing here talks to a channel: the mirror carries the change at its next pass.
 */

export type OwnPriceRow = {
  itemId: string;
  gtin: string | null;
  itemName: string;
  itemBrand: string | null;
  itemStyleCode: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  /** Own pairs on site (present), and those among them that may sell (checked, not blocked). */
  present: number;
  sellable: number;
  /** Our price, when set (the min validated price of those pairs; `mixed` when they differ). */
  ourPrice: number | null;
  mixed: boolean;
  /** The catalogue price the pairs sell at without a price of ours (null = unknown: no offer elected). */
  catalogPrice: number | null;
  /** Cheapest price of a depositor's pair of the same variant, when one is for sale: the one the channel picks first if lower. */
  partnerPrice: number | null;
  lastReceivedAt: string | null;
  /** Own pairs of this model and size already sold (whatever the channel). */
  sold: number;
  /** Lowest price another seller (StockX or a supplier feed) asks for the same pair, and who asks it. Null: none found. */
  marketLowest: number | null;
  marketOffers: number;
  marketSource: string | null;
  /** The automatic rule of the line (stay `amount` CHF or % under the lowest price), when there is one. */
  rule: { mode: "UNDERCUT_CHF" | "UNDERCUT_PCT"; amount: number } | null;
  /**
   * Own pairs of the line that came back from a customer since our price was last set (or that never had one): the
   * return asks for a look at the price here; nothing is discounted by itself.
   */
  returnedToPrice: number;
  lastReturnedAt: string | null;
};

/** Own pairs on site that came back from a customer and whose price was not looked at since (the "à repricer" count). */
export async function countReturnsToPrice(conn: WarehouseConn, siteId?: string | null): Promise<number> {
  const rows = await conn.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehouseUnit" u
    CROSS JOIN LATERAL (${RETURNED_AT_SQL}) rt
    LEFT JOIN LATERAL (SELECT max(v."validatedAt") AS "pricedAt" FROM "WarehouseUnitPrice" v WHERE v."unitId" = u."id" AND v."status" = 'VALIDATED' AND v."publicPrice" > 0) pv ON true
    WHERE u."ownerKind" = 'OWN' AND u."presence" = 'PRESENT' ${siteId ? Prisma.sql`AND u."currentSiteId" = ${siteId}` : Prisma.empty}
      AND rt."returnedAt" IS NOT NULL AND (pv."pricedAt" IS NULL OR pv."pricedAt" < rt."returnedAt")`);
  return rows[0]?.n ?? 0;
}

/** When the pair last came back from a customer: its return movement, or its arrival when it entered as a return. */
const RETURNED_AT_SQL = Prisma.sql`
  SELECT GREATEST(
    (SELECT max(m."createdAt") FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'CUSTOMER_RETURN'),
    CASE WHEN u."originType" = 'CUSTOMER_RETURN' THEN u."receivedAt" END
  ) AS "returnedAt"`;

const ACCENTED = "àáâãäåçèéêëìíîïñòóôõöùúûüýÿ";
const PLAIN = "aaaaaaceeeeiiiinooooouuuuyy";

/**
 * Pure. The words of a search as they are compared: small letters, no accents, LIKE signs escaped. Théo 28.12 typed
 * "pokemon" and found almost nothing: the cards are named "Pokémon".
 */
export function searchWords(raw: string | null | undefined): string[] {
  return String(raw ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[àáâãäåçèéêëìíîïñòóôõöùúûüýÿ]/g, (c) => PLAIN[ACCENTED.indexOf(c)]!)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .map((w) => w.replace(/[\\%_]/g, (c) => `\\${c}`));
}

export async function listOwnPrices(
  conn: WarehouseConn,
  input: { search?: string | null; only?: "PRICED" | "UNPRICED" | "RETURNED" | null; limit?: number; offset?: number } = {}
): Promise<{ items: OwnPriceRow[]; total: number }> {
  const limit = Math.min(300, Math.max(1, input.limit ?? 100));
  const offset = Math.max(0, input.offset ?? 0);
  const where: Prisma.Sql[] = [];
  const words = searchWords(input.search);
  if (words.length) {
    const text = Prisma.sql`translate(lower(concat_ws(' ', i."name", i."brand", i."styleCode", i."sizeLabel", i."gtin")), ${ACCENTED}, ${PLAIN})`;
    for (const w of words) where.push(Prisma.sql`${text} LIKE ${`%${w}%`}`);
  }
  if (input.only === "PRICED") where.push(Prisma.sql`g."ourPrice" IS NOT NULL`);
  if (input.only === "UNPRICED") where.push(Prisma.sql`g."ourPrice" IS NULL`);
  if (input.only === "RETURNED") where.push(Prisma.sql`g."returnedToPrice" > 0`);
  const filter = where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty;
  const rows = await conn.$queryRaw<(OwnPriceRow & { total: number })[]>(Prisma.sql`
    WITH g AS (
      SELECT u."itemId",
             count(*)::int AS "present",
             count(*) FILTER (WHERE u."qcState" = 'PASSED' AND u."saleState" <> 'BLOCKED')::int AS "sellable",
             min(v."publicPrice")::float8 AS "ourPrice",
             (count(DISTINCT v."publicPrice") > 1 OR (count(v."id") > 0 AND count(v."id") < count(*)))::bool AS "mixed",
             max(u."receivedAt") AS "lastReceivedAt",
             count(*) FILTER (WHERE rt."returnedAt" IS NOT NULL AND (v."validatedAt" IS NULL OR v."validatedAt" < rt."returnedAt"))::int AS "returnedToPrice",
             max(rt."returnedAt") AS "lastReturnedAt"
      FROM "WarehouseUnit" u
      LEFT JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED' AND v."currency" = 'CHF' AND v."publicPrice" > 0
      CROSS JOIN LATERAL (${RETURNED_AT_SQL}) rt
      WHERE u."ownerKind" = 'OWN' AND u."presence" = 'PRESENT'
      GROUP BY u."itemId"),
    sd AS (
      SELECT u."itemId", count(*)::int AS "sold" FROM "WarehouseUnit" u
      WHERE u."ownerKind" = 'OWN' AND u."presence" = 'OUT' AND u."outReason" = 'SOLD' GROUP BY u."itemId"),
    p AS (
      SELECT u."itemId", min(v."publicPrice")::float8 AS "partnerPrice"
      FROM "WarehouseUnit" u JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED' AND v."publicPrice" > 0
      JOIN "Partner" pa ON pa."id" = u."ownerPartnerId" AND pa."active"
      WHERE u."ownerKind" = 'PARTNER' AND u."presence" = 'PRESENT' AND u."qcState" = 'PASSED' AND u."saleState" <> 'BLOCKED' AND v."itemId" = u."itemId"
        AND EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" ag WHERE ag."partnerId" = u."ownerPartnerId" AND ag."status" = 'ACTIVE')
        AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" sa WHERE sa."unitId" = u."id" AND sa."status" = 'ACTIVE')
      GROUP BY u."itemId")
    SELECT g."itemId", i."gtin", i."name" AS "itemName", i."brand" AS "itemBrand", i."styleCode" AS "itemStyleCode", CASE WHEN coalesce(i."sizeEu", '') <> '' AND (i."sizeLabel" ILIKE 'US%' OR i."sizeLabel" ILIKE 'UK%')
           THEN 'EU ' || i."sizeEu" || ' (' || i."sizeLabel" || ')' ELSE i."sizeLabel" END AS "itemSizeLabel",
           i."imageUrl" AS "itemImageUrl", g."present", g."sellable", g."ourPrice", g."mixed", p."partnerPrice", g."lastReceivedAt", g."returnedToPrice", g."lastReturnedAt",
           coalesce(sd."sold", 0)::int AS "sold", count(*) OVER ()::int AS "total"
    FROM g JOIN "WarehouseItem" i ON i."id" = g."itemId" LEFT JOIN p ON p."itemId" = g."itemId" LEFT JOIN sd ON sd."itemId" = g."itemId"
    ${filter}
    ORDER BY i."name", i."sizeLabel", g."itemId" LIMIT ${limit} OFFSET ${offset}`);
  const catalog = await readCatalogPrices(rows.map((r) => r.gtin).filter((g): g is string => Boolean(g)), false);
  const itemIds = rows.map((r) => r.itemId);
  const [market, rules] = await Promise.all([marketForItems(conn, itemIds, { partnerId: OWN_PRICING_SCOPE }).catch(() => ({})), listPricingRules(conn, OWN_PRICING_SCOPE, itemIds).catch(() => ({}))]);
  const items: OwnPriceRow[] = rows.map(({ total: _t, ...r }) => ({
    ...r,
    marketLowest: (market as any)[r.itemId]?.lowest ?? null,
    marketOffers: (market as any)[r.itemId]?.offers ?? 0,
    marketSource: (market as any)[r.itemId]?.providerKey ?? null,
    rule: (rules as any)[r.itemId] ? { mode: (rules as any)[r.itemId].mode, amount: Number((rules as any)[r.itemId].amount) } : null,
    ourPrice: r.ourPrice == null ? null : Number(r.ourPrice),
    partnerPrice: r.partnerPrice == null ? null : Number(r.partnerPrice),
    catalogPrice: catalogFor(catalog, r.gtin),
    lastReceivedAt: r.lastReceivedAt ? new Date(r.lastReceivedAt as unknown as string).toISOString() : null,
    returnedToPrice: Number(r.returnedToPrice ?? 0),
    lastReturnedAt: r.lastReturnedAt ? new Date(r.lastReturnedAt as unknown as string).toISOString() : null,
  }));
  return { items, total: rows[0]?.total ?? 0 };
}

function catalogFor(map: Map<string, number>, gtin: string | null): number | null {
  if (!gtin) return null;
  const digits = gtin.replace(/\D/g, "");
  for (const k of [digits, digits.replace(/^0+/, ""), digits.padStart(13, "0"), digits.padStart(14, "0")]) {
    const v = map.get(k);
    if (v != null) return v;
  }
  return null;
}

/**
 * Our price for every own pair of one variant (null clears it: back to the catalogue price). One operation per
 * pair underneath (`<opKey>:<unitId>`), so a retry never doubles a price.
 */
export async function setOwnItemPrice(
  db: WarehouseDb,
  input: { opKey: string; itemId: string; publicPrice: number | string | null; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ itemId: string; units: number; publicPrice: number | null }>> {
  const raw = input.publicPrice;
  const price = raw === null || raw === undefined || String(raw).trim() === "" ? null : Number(String(raw).replace(",", "."));
  if (price !== null && (!Number.isFinite(price) || price <= 0 || price > 100_000)) throw invalid("Prix invalide.");
  const units = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "WarehouseUnit" WHERE "itemId" = ${input.itemId} AND "ownerKind" = 'OWN' AND "presence" = 'PRESENT' ORDER BY "id"`);
  if (!units.length) throw notFound("Paire de notre stock pour ce modèle");
  if (price !== null) {
    for (const u of units) {
      await setUnitPrice(db, { opKey: `${input.opKey}:${u.id}`, unitId: u.id, publicPrice: price, sellerNet: null, currency: "CHF", note: input.note ?? "Prix du stock propre" }, ctx);
    }
    return { opKey: input.opKey, replayed: false, itemId: input.itemId, units: units.length, publicPrice: price };
  }
  return runOperation(db, { opKey: input.opKey, kind: "OWN_PRICE_CLEAR", request: input, ctx }, async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseUnitPrice" SET "status" = 'SUPERSEDED', "updatedAt" = now()
      WHERE "unitId" IN (${Prisma.join(units.map((u) => u.id))}) AND "status" IN ('PROPOSED', 'VALIDATED')`);
    return { itemId: input.itemId, units: units.length, publicPrice: null };
  });
}

/**
 * A price belongs to a pair, so a pair put in stock after its model was priced had none (28.12: 8 Therma-FIT hoods
 * entered two minutes after the 40 CHF): it sold at the model's price as long as an older one was there, then at the
 * catalogue price. It takes the price of the other own pairs of its model, when they all have the same one. A pair back
 * from a customer keeps waiting for a look (« à repricer »).
 */
export async function priceNewOwnPairs(db: WarehouseDb): Promise<{ priced: number }> {
  const rows = await db.$queryRaw<{ unitId: string; price: string; priceId: string }[]>(NEW_OWN_PAIRS_SQL);
  let priced = 0;
  for (const r of rows) {
    const done = await setUnitPrice(
      db,
      { opKey: `own-price-arrival:${r.unitId}:${r.priceId}`, unitId: r.unitId, publicPrice: r.price, sellerNet: null, currency: "CHF", note: "Prix du modèle, paire arrivée après" },
      SYSTEM_ACTOR
    ).catch(() => null);
    if (done) priced += 1;
  }
  return { priced };
}

export const NEW_OWN_PAIRS_SQL = Prisma.sql`
  WITH m AS (
    SELECT u."itemId", min(v."publicPrice")::text AS "price", min(v."id") AS "priceId"
    FROM "WarehouseUnit" u JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED' AND v."currency" = 'CHF' AND v."publicPrice" > 0
    WHERE u."ownerKind" = 'OWN' AND u."presence" = 'PRESENT'
    GROUP BY u."itemId" HAVING count(DISTINCT v."publicPrice") = 1)
  SELECT u."id" AS "unitId", m."price", m."priceId"
  FROM "WarehouseUnit" u JOIN m ON m."itemId" = u."itemId"
  WHERE u."ownerKind" = 'OWN' AND u."presence" = 'PRESENT' AND u."originType" IS DISTINCT FROM 'CUSTOMER_RETURN'
    AND NOT EXISTS (SELECT 1 FROM "WarehouseUnitPrice" v WHERE v."unitId" = u."id" AND v."status" = 'VALIDATED')
    AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" x WHERE x."unitId" = u."id" AND x."type" = 'CUSTOMER_RETURN')
  ORDER BY u."id" LIMIT 500`;

/**
 * The same gestures as a depositor's « Mes prix » for our own pairs: a fixed price, or an automatic rule (stay X CHF
 * or X % under the lowest price, never more than 30 % under it, kept up to date by the auto-prices loop), or back to
 * the catalogue price. Admin only. Rules and prices live in the depositor tables under OWN_PRICING_SCOPE.
 */
export async function applyOwnPricing(
  db: WarehouseDb,
  input: { opKey: string; itemIds: string[]; mode: "FIXED" | "UNDERCUT_CHF" | "UNDERCUT_PCT" | "CLEAR"; value?: number | string | null },
  ctx: ActorContext
): Promise<{ updated: number; units: number; lines: Pick<PartnerPricingLine, "itemId" | "newPublicPrice" | "market" | "skipped">[] }> {
  requireAdmin(ctx, "Fixer un prix");
  const ids = [...new Set((input.itemIds ?? []).filter(Boolean))].slice(0, 300);
  if (ids.length === 0) throw invalid("Aucun modèle sélectionné.");
  if (input.mode === "CLEAR") {
    let units = 0;
    for (const itemId of ids) {
      const r = await setOwnItemPrice(db, { opKey: `${input.opKey}:${itemId}`, itemId, publicPrice: null }, ctx).catch(() => null);
      if (r && "units" in r) units += r.units;
    }
    await db.$executeRaw(Prisma.sql`DELETE FROM "WarehousePricingRule" WHERE "partnerId" = ${OWN_PRICING_SCOPE} AND "itemId" IN (${Prisma.join(ids)})`);
    return { updated: ids.length, units, lines: ids.map((itemId) => ({ itemId, newPublicPrice: null, market: null, skipped: null })) };
  }
  const r = await applyPartnerPricing(db, { opKey: input.opKey, partnerId: OWN_PRICING_SCOPE, itemIds: ids, mode: input.mode, value: input.value ?? "" }, ctx);
  return { updated: r.updated, units: r.units, lines: r.lines.map((l) => ({ itemId: l.itemId, newPublicPrice: l.newPublicPrice, market: l.market, skipped: l.skipped })) };
}

/** Brings the automatic prices of our own pairs up to date with the market (throttled to 2 minutes unless forced). */
export const refreshOwnAutoPrices = (db: WarehouseDb, opts: { force?: boolean } = {}) => refreshAutoPrices(db, OWN_PRICING_SCOPE, opts);

export type OwnSaleRow = {
  unitId: string;
  itemName: string;
  itemBrand: string | null;
  itemStyleCode: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  soldAt: string;
  /** Channel and order of the sale, when the exit came from an order (GALAXUS_DIRECT, SHOPIFY…). */
  channel: string | null;
  orderRef: string | null;
  /** Price the pair was sold at, when the sale recorded it. */
  priceChf: number | null;
  /** The reason written at the exit, for the pairs that left without an order (« Bonnets… tous vendus »). */
  note: string | null;
};

export type OwnSalesAnswer = { items: OwnSaleRow[]; total: number; revenueChf: number; pricedSales: number; last30Days: number };

/** Sold pairs of our own stock, newest first, with the price recorded at the sale. Read only. */
export async function listOwnSales(conn: WarehouseConn, input: { limit?: number; offset?: number } = {}): Promise<OwnSalesAnswer> {
  const limit = Math.min(300, Math.max(1, input.limit ?? 100));
  const offset = Math.max(0, input.offset ?? 0);
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT u."id" AS "unitId", i."name" AS "itemName", i."brand" AS "itemBrand", i."styleCode" AS "itemStyleCode", CASE WHEN coalesce(i."sizeEu", '') <> '' AND (i."sizeLabel" ILIKE 'US%' OR i."sizeLabel" ILIKE 'UK%')
           THEN 'EU ' || i."sizeEu" || ' (' || i."sizeLabel" || ')' ELSE i."sizeLabel" END AS "itemSizeLabel",
           i."imageUrl" AS "itemImageUrl", u."outAt" AS "soldAt", a."channel", a."orderRef", (a."terms"->>'priceChf')::float8 AS "priceChf",
           CASE WHEN a."id" IS NULL THEN (SELECT m."reason" FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'OUT' ORDER BY m."seq" DESC LIMIT 1) END AS "note"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    LEFT JOIN LATERAL (SELECT x."id", x."channel", x."orderRef", x."terms" FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" ORDER BY x."createdAt" DESC LIMIT 1) a ON true
    WHERE u."ownerKind" = 'OWN' AND u."presence" = 'OUT' AND u."outReason" = 'SOLD'
    ORDER BY u."outAt" DESC NULLS LAST, u."id" DESC LIMIT ${limit} OFFSET ${offset}`);
  const tot = await conn.$queryRaw<{ total: number; revenue: number | null; priced: number; recent: number }[]>(Prisma.sql`
    SELECT count(*)::int AS "total",
           sum((a."terms"->>'priceChf')::float8) AS "revenue",
           count(*) FILTER (WHERE a."terms"->>'priceChf' IS NOT NULL)::int AS "priced",
           count(*) FILTER (WHERE u."outAt" >= now() - interval '30 days')::int AS "recent"
    FROM "WarehouseUnit" u
    LEFT JOIN LATERAL (SELECT x."terms" FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" ORDER BY x."createdAt" DESC LIMIT 1) a ON true
    WHERE u."ownerKind" = 'OWN' AND u."presence" = 'OUT' AND u."outReason" = 'SOLD'`);
  const t = tot[0];
  return {
    items: rows.map((r) => ({ ...r, soldAt: r.soldAt ? new Date(r.soldAt).toISOString() : "", priceChf: r.priceChf == null ? null : Number(r.priceChf) })),
    total: t?.total ?? 0,
    revenueChf: Math.round(Number(t?.revenue ?? 0) * 100) / 100,
    pricedSales: t?.priced ?? 0,
    last30Days: t?.recent ?? 0,
  };
}
