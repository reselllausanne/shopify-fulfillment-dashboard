import { loadCatalogPrices } from "./catalogPrice";
import { mirrorPushEnabled, mirrorSellablePolicy, warehouseGalaxusMirrorMode, type MirrorMode } from "./config";
import { loadCatalogProviderKeys, loadOpenDemand, loadWarehouseUnits, tableExists, type Query } from "./load";
import { diffMirrorRows, planWarehouseChannelStock, type SkipReason, type StoredRow } from "./plan";

/**
 * One pass, in two steps that only meet in the table:
 *
 *   1. WRITE  the pairs on the shelves, counted per barcode, into WarehouseChannelStock (the table the Galaxus
 *             stock and price exports read when the switch is on « live »). A barcode whose offer changes is marked
 *             `pendingPush`. Only that table and its heartbeat row are written. Skipped where the warehouse tables
 *             are not (a server that only publishes what a warehouse machine wrote).
 *   2. PUSH   (« live » only, through `push` given by the caller) the offers of the marked barcodes are patched in
 *             the feed snapshot and the feed queue is asked for a run; the mark is cleared once that worked, so a
 *             failed push is tried again at the next pass. Nothing here talks to Galaxus itself.
 */

export type Exec = (sql: string, params?: unknown[]) => Promise<unknown>;

export type MirrorRunReport = {
  mode: MirrorMode;
  /** Why nothing was done, when nothing was. */
  skipped?: string;
  /** The pass computed a result it refused to write. */
  refused?: string;
  units: number;
  sellableUnits: number;
  publishedUnits: number;
  heldUnits: number;
  skippedByReason: Partial<Record<SkipReason, number>>;
  rows: number;
  rowsNotInCatalog: number;
  orderBookKnown: boolean;
  written: number;
  changedGtins: string[];
  /** Barcodes whose offer was waiting to be pushed at this pass (this pass's changes included). */
  pendingPush: number;
  pushedProviderKeys: string[];
  pushError?: string;
  ms: number;
};

export type MirrorPush = (input: { providerKeys: string[]; offerChanged: boolean }) => Promise<unknown>;

const EMPTY = { units: 0, sellableUnits: 0, publishedUnits: 0, heldUnits: 0, skippedByReason: {}, rows: 0, rowsNotInCatalog: 0, orderBookKnown: false, written: 0, changedGtins: [], pendingPush: 0, pushedProviderKeys: [] };

/** A pass that would take more than half of a real listing down at once is a broken read until proven otherwise. */
export function dropTooLarge(before: number, after: number, env: Record<string, string | undefined> = process.env): boolean {
  if (["1", "true", "yes", "on"].includes(String(env.WAREHOUSE_GALAXUS_MIRROR_ALLOW_DROP ?? "").trim().toLowerCase())) return false;
  return before >= 20 && after < before * 0.5;
}

const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;

const UPSERT_SQL = `
  INSERT INTO "WarehouseChannelStock" AS s
    ("gtinKey", "gtin", "name", "sizeLabel", "onHand", "held", "qty", "ownQty", "partnerQty", "priceChf", "priceSource", "pendingPush", "nextOwner", "changedAt", "updatedAt")
  SELECT r."gtinKey", r."gtin", r."name", r."sizeLabel", r."onHand", r."held", r."qty", r."ownQty", r."partnerQty", r."priceChf", r."priceSource", r."pendingPush", r."nextOwner", ${UTC_NOW}, ${UTC_NOW}
  FROM jsonb_to_recordset($1::jsonb) AS r("gtinKey" text, "gtin" text, "name" text, "sizeLabel" text, "onHand" int, "held" int, "qty" int,
                                         "ownQty" int, "partnerQty" int, "priceChf" numeric, "priceSource" text, "pendingPush" text, "nextOwner" text)
  ON CONFLICT ("gtinKey") DO UPDATE SET
    "gtin" = excluded."gtin", "name" = excluded."name", "sizeLabel" = excluded."sizeLabel", "onHand" = excluded."onHand",
    "held" = excluded."held", "qty" = excluded."qty", "ownQty" = excluded."ownQty", "partnerQty" = excluded."partnerQty",
    "priceChf" = excluded."priceChf", "priceSource" = excluded."priceSource", "nextOwner" = excluded."nextOwner",
    "pendingPush" = CASE WHEN 'OFFER' IN (excluded."pendingPush", s."pendingPush") THEN 'OFFER' ELSE coalesce(excluded."pendingPush", s."pendingPush") END,
    "changedAt" = excluded."changedAt", "updatedAt" = excluded."updatedAt"`;

const PENDING_SQL = `SELECT "gtinKey", "gtin", "pendingPush", "changedAt"::text AS "changedAt" FROM "WarehouseChannelStock" WHERE "pendingPush" IS NOT NULL`;

/** Clears the mark only where the row has not changed since it was read: a change made meanwhile keeps its own. */
const CLEAR_PENDING_SQL = `
  UPDATE "WarehouseChannelStock" s SET "pendingPush" = NULL
  FROM jsonb_to_recordset($1::jsonb) AS p("gtinKey" text, "changedAt" text)
  WHERE s."gtinKey" = p."gtinKey" AND s."changedAt"::text = p."changedAt"`;

const HEARTBEAT_SQL = `
  INSERT INTO "WarehouseChannelStockMeta" ("id", "lastRunAt", "lastOkAt", "lastError", "report", "updatedAt")
  VALUES ('default', ${UTC_NOW}, CASE WHEN $1::text IS NULL THEN ${UTC_NOW} ELSE NULL END, $1::text, $2::jsonb, ${UTC_NOW})
  ON CONFLICT ("id") DO UPDATE SET
    "lastRunAt" = excluded."lastRunAt",
    "lastOkAt" = CASE WHEN $1::text IS NULL THEN excluded."lastRunAt" ELSE "WarehouseChannelStockMeta"."lastOkAt" END,
    "lastError" = excluded."lastError", "report" = excluded."report", "updatedAt" = excluded."updatedAt"`;

export async function readStoredRows(q: Query): Promise<StoredRow[]> {
  const rows = await q<any>(
    `SELECT "gtinKey", "gtin", "name", "sizeLabel", "onHand", "held", "qty", "ownQty", "partnerQty", "priceChf"::float8 AS "priceChf", "priceSource", "nextOwner"
     FROM "WarehouseChannelStock"`
  );
  return rows.map((r) => ({
    gtinKey: String(r.gtinKey),
    gtin: String(r.gtin),
    name: String(r.name ?? ""),
    sizeLabel: r.sizeLabel ?? null,
    onHand: Number(r.onHand),
    held: Number(r.held),
    qty: Number(r.qty),
    ownQty: Number(r.ownQty),
    partnerQty: Number(r.partnerQty),
    priceChf: r.priceChf == null ? null : Number(r.priceChf),
    priceSource: String(r.priceSource ?? "CATALOG"),
    nextOwner: r.nextOwner == null ? null : String(r.nextOwner),
  }));
}

export async function runWarehouseChannelMirror(deps: {
  q: Query;
  exec: Exec;
  push?: MirrorPush;
  env?: Record<string, string | undefined>;
}): Promise<MirrorRunReport> {
  const env = deps.env ?? process.env;
  const started = Date.now();
  const mode = warehouseGalaxusMirrorMode(env);
  const report: MirrorRunReport = { mode, ...EMPTY, changedGtins: [], pushedProviderKeys: [], skippedByReason: {}, ms: 0 };
  const done = () => ({ ...report, ms: Date.now() - started });
  if (mode === "off") return { ...done(), skipped: "switch off" };
  if (!(await tableExists(deps.q, "WarehouseChannelStock"))) return { ...done(), skipped: "table WarehouseChannelStock absent: run the migration" };

  if (await tableExists(deps.q, "WarehouseUnit")) await writeStep(deps, env, report);
  else report.skipped = "warehouse tables absent: nothing counted here";

  if (mode === "live" && mirrorPushEnabled(env) && deps.push && !report.refused) await pushStep(deps.q, deps.exec, deps.push, report);
  return done();
}

async function writeStep(deps: { q: Query; exec: Exec }, env: Record<string, string | undefined>, report: MirrorRunReport): Promise<void> {
  const units = await loadWarehouseUnits(deps.q);
  const current = await readStoredRows(deps.q);
  const gtins = units.flatMap((u) => [u.gtin, ...u.aliasGtins]);
  const catalog = await loadCatalogProviderKeys(deps.q, gtins).catch(() => null);
  const { known: orderBookKnown, demand } = await loadOpenDemand(deps.q, gtins);
  // Our own pairs without a validated price sell at the catalogue price: read it, once, for those barcodes only. When it
  // cannot be read nothing is written: ranking on a guess could publish a depositor's price over ours (or the reverse).
  const unpriced = units.filter((u) => u.ownerKind === "OWN" && u.presence === "PRESENT" && !u.reserved && !(u.validatedPrice != null && u.validatedPrice > 0));
  let catalogPrices: Map<string, number>;
  try {
    catalogPrices = unpriced.length ? await loadCatalogPrices(deps.q, unpriced.flatMap((u) => [u.gtin, ...u.aliasGtins])) : new Map();
  } catch (err) {
    report.refused = `catalogue prices unreadable (${err instanceof Error ? err.message.slice(0, 200) : String(err)}): nothing written`;
    await deps.exec(HEARTBEAT_SQL, [report.refused, JSON.stringify({ ...report, changedGtins: [] })]);
    return;
  }
  const plan = planWarehouseChannelStock({ units, policy: mirrorSellablePolicy(env), demand, catalogKeys: catalog ? new Set(catalog.keys()) : null, catalogPrices });
  const { upserts, channelChanged, offerChanged } = diffMirrorRows(current, plan.rows);

  Object.assign(report, {
    units: plan.totals.units,
    sellableUnits: plan.totals.sellableUnits,
    publishedUnits: plan.totals.publishedUnits,
    heldUnits: plan.totals.heldUnits,
    skippedByReason: plan.totals.skippedByReason,
    rows: plan.totals.rows,
    rowsNotInCatalog: plan.totals.rowsNotInCatalog,
    orderBookKnown,
    changedGtins: channelChanged,
  });
  const heartbeat = (error: string | null) => deps.exec(HEARTBEAT_SQL, [error, JSON.stringify({ ...report, changedGtins: report.changedGtins.slice(0, 50) })]);

  const before = current.reduce((n, r) => n + r.qty, 0);
  if (dropTooLarge(before, plan.totals.publishedUnits, env)) {
    report.refused = `published pairs would fall from ${before} to ${plan.totals.publishedUnits}: nothing written (WAREHOUSE_GALAXUS_MIRROR_ALLOW_DROP=1 to accept)`;
    report.changedGtins = [];
    await heartbeat(report.refused);
    return;
  }

  const offer = new Set(offerChanged);
  const stock = new Set(channelChanged);
  const marked = upserts.map((r) => ({ ...r, pendingPush: offer.has(r.gtinKey) ? "OFFER" : stock.has(r.gtinKey) ? "STOCK" : null }));
  for (let i = 0; i < marked.length; i += 500) {
    await deps.exec(UPSERT_SQL, [JSON.stringify(marked.slice(i, i + 500))]);
    report.written += Math.min(500, marked.length - i);
  }
  await heartbeat(null);
}

async function pushStep(q: Query, exec: Exec, push: MirrorPush, report: MirrorRunReport): Promise<void> {
  const pending = await q<{ gtinKey: string; gtin: string; pendingPush: string; changedAt: string }>(PENDING_SQL);
  report.pendingPush = pending.length;
  if (!pending.length) return;
  try {
    const catalog = await loadCatalogProviderKeys(q, pending.map((p) => p.gtin));
    const keys = [...new Set(pending.flatMap((p) => catalog.get(p.gtinKey) ?? []))];
    if (keys.length) await push({ providerKeys: keys, offerChanged: pending.some((p) => p.pendingPush === "OFFER") });
    // A barcode the catalogue does not know has nothing to push: its mark goes too.
    await exec(CLEAR_PENDING_SQL, [JSON.stringify(pending.map((p) => ({ gtinKey: p.gtinKey, changedAt: p.changedAt })))]);
    report.pushedProviderKeys = keys;
  } catch (err) {
    // The table is right and the marks stay: the next pass tries again. Said, not thrown.
    report.pushError = err instanceof Error ? err.message.slice(0, 300) : String(err);
  }
}
