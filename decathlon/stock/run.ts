import type { MirrorMode } from "@/lib/warehouseChannelStock/config";
import type { Query } from "@/lib/warehouseChannelStock/load";
import type { Exec } from "@/lib/warehouseChannelStock/mirror";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import { loadBlockedKeys } from "@/lib/channelSwitch/blocks";
import type { DecathlonOfferApi, LiveOffer } from "./api";
import { DECATHLON_STOCK_MAX_AGE_MS, decathlonMirrorMode } from "./config";
import { DECATHLON_SKU_PREFIX, EXCLUSIONS, assignPages, brandVerdict, decathlonSku, diffOffers, pageOf, planDecathlonOffers, skuForms, type Exclusion, type OfferState, type StockRow } from "./plan";
import { DECATHLON_COMMISSION } from "./pricing";

/**
 * One pass of the Decathlon leg: the warehouse count, priced for Decathlon, made true on Mirakl.
 *
 * What Decathlon was last told lives in DecathlonOfferSync (rows `WHS_…`). Every hour the live offers are read back
 * and replace that memory; an online offer that is not one of ours (an old StockX or partner offer) is removed, so
 * only pairs on our shelves can be sold there.
 */
export type DecathlonPassReport = {
  mode: MirrorMode;
  skipped?: string;
  /** Offers and pairs a customer can see and buy now (as of the last read-back). */
  offers: number;
  pairs: number;
  excluded: Partial<Record<Exclusion, { offers: number; pairs: number }>>;
  written: number;
  /** Among them, offers that did not exist yet: whether Decathlon shows them is known at the next read-back. */
  created: number;
  refused: { sku: string; name: string; why: string }[];
  foreignRemoved: number;
  /** Offers online that Decathlon does not show, with its reason. */
  inactive: { sku: string; why: string }[];
  commissionRate: number;
  readBack: boolean;
  sample: { name: string; size: string | null; qty: number; warehouse: number; price: number; payout: number }[];
  error?: string;
};

export type DecathlonPassDeps = {
  q: Query;
  exec: Exec;
  api: DecathlonOfferApi;
  /** Read the live offers back at this pass. */
  readBack: boolean;
  now?: Date;
  env?: Record<string, string | undefined>;
};

const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;

const ROWS_SQL = `
  SELECT s."gtinKey", s."gtin", s."name", s."sizeLabel", s."qty", s."priceChf"::float8 AS "priceChf", s."nextOwner",
         (SELECT i."brand" FROM "WarehouseItem" i WHERE i."gtin" = s."gtin" AND i."brand" IS NOT NULL LIMIT 1) AS "brand"
  FROM "WarehouseChannelStock" s WHERE s."qty" > 0`;

const STATES_SQL = `
  SELECT "providerKey" AS "sku", "gtin" AS "ean", "productStatus", "lastStock" AS "stock", "lastPrice"::float8 AS "price",
         "productStatusCheckedAt"::text AS "checkedAt"
  FROM "DecathlonOfferSync" WHERE "providerKey" LIKE 'WHS\\_%'`;

/** Decathlon units ordered since the last warehouse count (their pair is not held back in it yet). */
const NOT_COUNTED_SQL = `
  SELECT ltrim(l."gtin", '0') AS "gtinKey", sum(l."quantity")::int AS "units"
  FROM "DecathlonOrderLine" l JOIN "DecathlonOrder" o ON o."id" = l."orderId"
  WHERE o."orderDate" > ${UTC_NOW} - interval '2 days' AND l."gtin" IS NOT NULL
    AND coalesce(upper(o."orderState"), '') NOT IN ('CANCELED', 'CANCELLED', 'ORDER_CANCELLED', 'REFUSED', 'REFUNDED', 'CLOSED', 'SHIPPED', 'RECEIVED', 'TO_COLLECT')
    AND NOT EXISTS (SELECT 1 FROM "OrderBookUnit" b WHERE b."channel" = 'DECATHLON' AND b."lineRef" = l."id"
                      AND b."createdAt" < (SELECT m."lastRunAt" - interval '1 minute' FROM "WarehouseChannelStockMeta" m WHERE m."id" = 'default'))
  GROUP BY 1`;

/** The dearest commission really taken on the recent lines, so that a raise by Decathlon raises our prices by itself. */
const COMMISSION_SQL = `
  SELECT max(round((l."rawJson"->>'commission_fee')::numeric / nullif((l."rawJson"->>'price')::numeric, 0), 4))::float8 AS "rate"
  FROM "DecathlonOrderLine" l JOIN "DecathlonOrder" o ON o."id" = l."orderId"
  WHERE o."orderDate" > ${UTC_NOW} - interval '60 days' AND (l."rawJson"->>'price')::numeric >= 20`;

const UPSERT_STATE_SQL = `
  INSERT INTO "DecathlonOfferSync" AS d
    ("id", "providerKey", "gtin", "productStatus", "productStatusCheckedAt", "lastStock", "lastPrice", "lastStockSyncedAt", "lastPriceSyncedAt", "offerCreatedAt", "lastOfferSyncAt", "lastError", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, r."sku", r."ean", 'KNOWN', ${UTC_NOW}, r."stock", r."price", ${UTC_NOW}, ${UTC_NOW}, ${UTC_NOW}, ${UTC_NOW}, r."error", ${UTC_NOW}, ${UTC_NOW}
  FROM jsonb_to_recordset($1::jsonb) AS r("sku" text, "ean" text, "stock" int, "price" numeric, "error" text)
  ON CONFLICT ("providerKey") DO UPDATE SET
    "lastStock" = excluded."lastStock", "lastPrice" = excluded."lastPrice", "lastStockSyncedAt" = excluded."lastStockSyncedAt",
    "lastPriceSyncedAt" = excluded."lastPriceSyncedAt", "offerCreatedAt" = coalesce(d."offerCreatedAt", excluded."offerCreatedAt"),
    "lastOfferSyncAt" = excluded."lastOfferSyncAt", "lastError" = excluded."lastError", "updatedAt" = excluded."updatedAt"`;

/** What Decathlon shows, remembered as it is (null = not online). */
const READ_BACK_SQL = `
  INSERT INTO "DecathlonOfferSync" AS d ("id", "providerKey", "gtin", "productStatus", "productStatusCheckedAt", "lastStock", "lastPrice", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, r."sku", r."ean", r."status", ${UTC_NOW}, r."stock", r."price", ${UTC_NOW}, ${UTC_NOW}
  FROM jsonb_to_recordset($1::jsonb) AS r("sku" text, "ean" text, "status" text, "stock" int, "price" numeric)
  ON CONFLICT ("providerKey") DO UPDATE SET "gtin" = excluded."gtin", "productStatus" = excluded."productStatus", "lastStock" = excluded."lastStock", "lastPrice" = excluded."lastPrice", "updatedAt" = excluded."updatedAt"`;

const UPSERT_PRODUCT_SQL = `
  INSERT INTO "DecathlonOfferSync" AS d ("id", "providerKey", "gtin", "productStatus", "productStatusCheckedAt", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, r."sku", r."ean", r."status", ${UTC_NOW}, ${UTC_NOW}, ${UTC_NOW}
  FROM jsonb_to_recordset($1::jsonb) AS r("sku" text, "ean" text, "status" text)
  ON CONFLICT ("providerKey") DO UPDATE SET "gtin" = coalesce(excluded."gtin", d."gtin"), "productStatus" = excluded."productStatus",
    "productStatusCheckedAt" = excluded."productStatusCheckedAt", "updatedAt" = excluded."updatedAt"`;

const HEARTBEAT_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('decathlon', ${UTC_NOW}, CASE WHEN $1::text IS NULL THEN ${UTC_NOW} ELSE NULL END, $1::text, $2::jsonb, ${UTC_NOW})
  ON CONFLICT ("id") DO UPDATE SET "lastRunAt" = excluded."lastRunAt",
    "lastOkAt" = CASE WHEN $1::text IS NULL THEN excluded."lastRunAt" ELSE "WarehouseChannelStockMeta"."lastOkAt" END,
    "lastError" = excluded."lastError", "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

/** A barcode Decathlon did not know is asked again once a day: pages get created. */
const RECHECK_MS = 24 * 3_600_000;
const WRITE_CHUNK = 500;

export async function loadStockRows(q: Query): Promise<StockRow[]> {
  return (await q<any>(ROWS_SQL)).map((r) => ({ gtinKey: String(r.gtinKey), gtin: String(r.gtin), name: String(r.name ?? ""), brand: r.brand ?? null, sizeLabel: r.sizeLabel ?? null, qty: Number(r.qty), priceChf: r.priceChf == null ? null : Number(r.priceChf), nextOwner: r.nextOwner ?? null }));
}

export async function loadOfferStates(q: Query): Promise<{ states: Map<string, OfferState>; checkedAt: Map<string, number> }> {
  const stored = await q<any>(STATES_SQL);
  return {
    states: new Map(stored.map((s) => [String(s.sku), { sku: String(s.sku), ean: s.ean ?? null, productStatus: s.productStatus ?? null, stock: s.stock == null ? null : Number(s.stock), price: s.price == null ? null : Number(s.price) }])),
    checkedAt: new Map(stored.map((s) => [String(s.sku), s.checkedAt ? Date.parse(`${String(s.checkedAt).replace(" ", "T")}Z`) : 0])),
  };
}

export async function runDecathlonStockPass(deps: DecathlonPassDeps): Promise<DecathlonPassReport> {
  const mode = decathlonMirrorMode(deps.env ?? process.env);
  const now = deps.now ?? new Date();
  const report: DecathlonPassReport = { mode, offers: 0, pairs: 0, excluded: {}, written: 0, created: 0, refused: [], foreignRemoved: 0, inactive: [], commissionRate: DECATHLON_COMMISSION, readBack: false, sample: [] };
  if (mode === "off") return { ...report, skipped: "switch off" };
  const live = mode === "live";
  const heartbeat = (error: string | null) => deps.exec(HEARTBEAT_SQL, [error, JSON.stringify({ ...report, refused: report.refused.slice(0, 50), inactive: report.inactive.slice(0, 50) })]);

  try {
    const [meta] = await deps.q<{ at: string | null }>(`SELECT to_char("lastOkAt", 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "at" FROM "WarehouseChannelStockMeta" WHERE "id" = 'default'`);
    const age = meta?.at ? now.getTime() - Date.parse(meta.at) : Infinity;
    if (age > DECATHLON_STOCK_MAX_AGE_MS) {
      report.skipped = "comptage de l'entrepôt trop ancien : rien n'est envoyé";
      await heartbeat(report.skipped);
      return report;
    }

    const rows = await loadStockRows(deps.q);
    const { states, checkedAt } = await loadOfferStates(deps.q);
    const blocked = await loadBlockedKeys(deps.q, "DECATHLON");

    // 1. What Decathlon really shows replaces what we remember.
    let foreign: string[] = [];
    const justHidden = new Set<string>();
    if (deps.readBack) {
      const online = await deps.api.listOffers();
      const before = new Map([...states].map(([sku, s]) => [sku, s.productStatus]));
      foreign = applyReadBack(states, online);
      for (const s of states.values()) if (s.productStatus === "HIDDEN" && before.get(s.sku) !== "HIDDEN") justHidden.add(gtinKey(s.sku.slice(DECATHLON_SKU_PREFIX.length)));
      report.inactive = online.filter((o) => o.sku.startsWith(DECATHLON_SKU_PREFIX) && !o.active && o.qty > 0).map((o) => ({ sku: o.sku, why: o.inactivity.join(", ") || "inconnue" }));
      report.readBack = true;
      const memory = [...states.values()].filter((s) => s.ean && s.productStatus !== "UNKNOWN");
      if (memory.length) await deps.exec(READ_BACK_SQL, [JSON.stringify(memory.map((s) => ({ sku: s.sku, ean: s.ean, status: s.productStatus, stock: s.stock, price: s.price })))]);
    }

    // 2. Barcodes whose product page is not known, or is hidden: is there one, or another one? Asked once a day.
    const askedAt = (key: string) => Math.max(...skuForms(key).map((sku) => checkedAt.get(sku) ?? 0));
    const ask = rows.filter((r) => !brandVerdict(r) && r.priceChf != null && pageOf(states, r.gtinKey)?.productStatus !== "KNOWN" && (justHidden.has(r.gtinKey) || now.getTime() - askedAt(r.gtinKey) > RECHECK_MS));
    if (ask.length) {
      const found = await deps.api.findProducts(ask.map((r) => r.gtinKey));
      const learned = ask.flatMap((r) => {
        const added = assignPages(states, r.gtinKey, found.get(r.gtinKey) ?? []).map((s) => ({ sku: s.sku, ean: s.ean, status: "KNOWN" }));
        // Nothing new: remembered as asked, on the barcode's first code.
        const first = states.get(decathlonSku(r.gtinKey));
        return added.length ? added : [{ sku: decathlonSku(r.gtinKey), ean: first?.ean ?? null, status: first?.productStatus ?? "UNKNOWN" }];
      });
      await deps.exec(UPSERT_PRODUCT_SQL, [JSON.stringify(learned)]);
    }

    // 3. The plan.
    const [c] = await deps.q<{ rate: number | null }>(COMMISSION_SQL);
    report.commissionRate = Math.max(DECATHLON_COMMISSION, commissionSeen(c?.rate));
    const notCounted = new Map((await deps.q<{ gtinKey: string; units: number }>(NOT_COUNTED_SQL)).map((r) => [String(r.gtinKey), Number(r.units)]));
    const { targets, excluded } = planDecathlonOffers({ rows, states, soldNotCounted: notCounted, blocked, commissionRate: report.commissionRate });
    for (const e of excluded) {
      const b = (report.excluded[e.reason] ??= { offers: 0, pairs: 0 });
      b.offers += 1;
      b.pairs += e.qty;
    }
    const visible = targets.filter((t) => t.visible && t.qty > 0);
    report.offers = visible.length;
    report.pairs = visible.reduce((n, t) => n + t.qty, 0);
    report.sample = visible.slice(0, 20).map((t) => ({ name: t.name, size: t.sizeLabel, qty: t.qty, warehouse: t.warehousePriceChf, price: t.priceChf, payout: t.payoutChf }));

    // 4. Written in « live » only.
    const writes = diffOffers(targets, states);
    if (live && (writes.length || foreign.length)) {
      const names = new Map(targets.map((t) => [t.sku, t.name]));
      for (let i = 0; i < Math.max(1, writes.length); i += WRITE_CHUNK) {
        const chunk = writes.slice(i, i + WRITE_CHUNK);
        const res = await deps.api.writeOffers(chunk, i === 0 ? foreign : []);
        if (res.failed) throw new Error(`Import ${res.importId} refusé en entier par Mirakl`);
        // Not finished: nothing is remembered, the same rows go again at the next pass.
        if (!res.done) throw new Error(`Import ${res.importId} toujours en cours chez Mirakl après 4 min`);
        const accepted = chunk.filter((w) => !res.errors.has(w.sku));
        for (const w of chunk) if (res.errors.has(w.sku)) report.refused.push({ sku: w.sku, name: names.get(w.sku) ?? w.sku, why: res.errors.get(w.sku)! });
        if (accepted.length) await deps.exec(UPSERT_STATE_SQL, [JSON.stringify(accepted.map((w) => ({ sku: w.sku, ean: w.ean, stock: w.qty, price: w.priceChf, error: null })))]);
        // « The product does not exist »: asked again tomorrow, not every five minutes.
        const gone = chunk.filter((w) => /does not exist|n'existe pas/i.test(res.errors.get(w.sku) ?? ""));
        if (gone.length) await deps.exec(UPSERT_PRODUCT_SQL, [JSON.stringify(gone.map((w) => ({ sku: w.sku, ean: w.ean, status: "UNKNOWN" })))]);
        report.written += accepted.length;
        report.created += accepted.filter((w) => states.get(w.sku)?.stock == null).length;
      }
      report.foreignRemoved = foreign.length;
    }
    await heartbeat(null);
    return report;
  } catch (err) {
    report.error = err instanceof Error ? err.message.slice(0, 300) : String(err);
    await heartbeat(report.error).catch(() => undefined);
    return report;
  }
}

/** A rate far from what a commission can be is a broken line, not a raise. */
export function commissionSeen(rate: number | null | undefined): number {
  const r = Number(rate) || 0;
  // One cent of rounding on a small price reads as 17.02 %: only a real raise counts.
  return r > DECATHLON_COMMISSION + 0.001 && r < 0.35 ? r : 0;
}

/** Decathlon does not show the page itself (not validated, refused): nothing in the offer can change that. */
const pageHidden = (o: LiveOffer) => !o.active && o.inactivity.some((r) => r.startsWith("PRODUCT_STATUS"));

/** Live offers → our memory of them. Returns the offers that are not ours to keep online. */
export function applyReadBack(states: Map<string, OfferState>, online: LiveOffer[]): string[] {
  const seen = new Set<string>();
  const foreign: string[] = [];
  for (const o of online) {
    if (!o.sku.startsWith(DECATHLON_SKU_PREFIX)) {
      foreign.push(o.sku);
      continue;
    }
    seen.add(o.sku);
    const s = states.get(o.sku);
    // An offer at zero says nothing of its page: what was known stays.
    const productStatus = pageHidden(o) ? "HIDDEN" : o.active || o.qty > 0 ? "KNOWN" : (s?.productStatus ?? "KNOWN");
    states.set(o.sku, { sku: o.sku, ean: s?.ean ?? o.ean ?? null, productStatus, stock: o.qty, price: o.price });
  }
  // Not online any more: to be created again if there is something to sell.
  for (const s of states.values()) if (!seen.has(s.sku) && s.stock != null) states.set(s.sku, { ...s, stock: null, price: null });
  return foreign;
}

export const exclusionWords = (r: Exclusion) => EXCLUSIONS[r];
