import { gtinCandidates } from "@/shopify/restock/gtinNormalize";
import { demandByGtinKey, gtinKey, type DemandLine, type MirrorUnit } from "./plan";

/**
 * The reads behind the warehouse → channel mirror. Every function takes the query runner it must use, so the same
 * SQL serves the worker (the application's connection) and the dry-run script (two read-only sessions, the
 * warehouse database on one side and the main one on the other). SELECT only.
 */
export type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

/** Every spelling a catalogue may store for these barcodes (UPC-12, EAN-13, GTIN-14). */
export function gtinForms(values: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const v of values) for (const f of gtinCandidates(String(v ?? ""))) out.add(f);
  return [...out];
}

export async function tableExists(q: Query, table: string): Promise<boolean> {
  const rows = await q<{ ok: string | null }>(`SELECT to_regclass($1::text)::text AS ok`, [`public."${table.replace(/"/g, "")}"`]);
  return Boolean(rows[0]?.ok);
}

const UNITS_SQL = `
  SELECT u."id" AS "unitId", u."itemId", i."status" AS "itemStatus", i."gtin", i."name", i."brand", i."sizeLabel",
         ARRAY(SELECT a."value" FROM "WarehouseItemAlias" a
                WHERE a."itemId" = i."id" AND a."namespace" = 'GTIN' ORDER BY a."value") AS "aliasGtins",
         u."ownerKind", p."key" AS "partnerKey", u."presence", u."qcState", u."saleState", u."condition", u."boxCondition",
         s."code" AS "siteCode",
         EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE') AS "reserved",
         (SELECT min(pr."publicPrice")::float8 FROM "WarehouseUnitPrice" pr
           WHERE pr."unitId" = u."id" AND pr."itemId" = u."itemId" AND pr."status" = 'VALIDATED'
             AND pr."publicPrice" > 0 AND pr."currency" = 'CHF') AS "validatedPrice",
         p."active" AS "partnerActive", u."receivedAt"::text AS "receivedAt",
         EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" a WHERE a."partnerId" = u."ownerPartnerId" AND a."status" = 'ACTIVE') AS "agreementActive"
  FROM "WarehouseUnit" u
  JOIN "WarehouseItem" i ON i."id" = u."itemId"
  LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
  LEFT JOIN "WarehouseSite" s ON s."id" = u."currentSiteId"
  WHERE u."presence" = 'PRESENT'
    AND (u."ownerKind" <> 'PARTNER' OR p."active" = true)
  ORDER BY u."id"`;

/**
 * Every pair on site, with what decides whether it may be offered: the owner (partner active, ACTIVE agreement,
 * validated price: lib/warehouse/pairChoice), the control, the sale block, the reception date for the tie-break.
 * A depositor pair whose partner is inactive (or whose partner row is missing) is left out: it is never offered, and its
 * barcode falls back to zero at the next pass.
 */
export async function loadWarehouseUnits(q: Query): Promise<MirrorUnit[]> {
  const rows = await q<any>(UNITS_SQL);
  return rows.map((r) => ({
    unitId: String(r.unitId),
    itemId: String(r.itemId),
    itemStatus: String(r.itemStatus ?? ""),
    gtin: r.gtin ? String(r.gtin) : null,
    aliasGtins: Array.isArray(r.aliasGtins) ? r.aliasGtins.map(String) : [],
    name: String(r.name ?? ""),
    brand: r.brand ? String(r.brand) : null,
    sizeLabel: r.sizeLabel ? String(r.sizeLabel) : null,
    ownerKind: String(r.ownerKind ?? "UNKNOWN"),
    partnerKey: r.partnerKey ? String(r.partnerKey) : null,
    presence: String(r.presence ?? ""),
    qcState: String(r.qcState ?? ""),
    saleState: String(r.saleState ?? ""),
    condition: String(r.condition ?? "UNKNOWN"),
    boxCondition: String(r.boxCondition ?? "UNKNOWN"),
    siteCode: r.siteCode ? String(r.siteCode) : null,
    reserved: Boolean(r.reserved),
    validatedPrice: r.validatedPrice == null ? null : Number(r.validatedPrice),
    partnerActive: r.partnerActive === true,
    agreementActive: r.agreementActive === true,
    receivedAt: r.receivedAt ? String(r.receivedAt) : null,
  }));
}

/** Order-book states in which a pair of ours may be what the customer gets: nothing bought elsewhere yet, or ours already. */
export const DEMAND_STATES = ["ORDERED", "IN_STOCK", "PICKED", "PACKED"] as const;

const DEMAND_SQL = `
  SELECT b."gtin", count(*)::int AS "units",
         (SELECT count(*)::int FROM "WarehouseSaleAllocation" x
           WHERE x."status" = 'ACTIVE' AND x."channel" = b."channel" AND x."lineRef" = b."lineRef") AS "reservedUnits"
  FROM "OrderBookUnit" b
  WHERE b."state" = ANY($1::text[]) AND b."gtin" = ANY($2::text[])
  GROUP BY b."channel", b."lineRef", b."gtin"`;

/**
 * Pairs to hold back per barcode: open order lines for a barcode we hold, minus the pairs already reserved for
 * them. Without the order book (tables absent) there is nothing to hold and `known` says so.
 */
export async function loadOpenDemand(q: Query, gtins: Iterable<string | null | undefined>): Promise<{ known: boolean; demand: Map<string, number> }> {
  const forms = gtinForms(gtins);
  if (!forms.length) return { known: true, demand: new Map() };
  if (!(await tableExists(q, "OrderBookUnit"))) return { known: false, demand: new Map() };
  const rows = await q<DemandLine>(DEMAND_SQL, [[...DEMAND_STATES], forms]);
  return { known: true, demand: demandByGtinKey(rows.map((r) => ({ gtin: r.gtin, units: Number(r.units), reservedUnits: Number(r.reservedUnits) }))) };
}

const CHUNK = 2000;

/** Barcode key → offer keys (ProviderKey) the channel catalogue holds for it. One indexed lookup per 2000 spellings. */
export async function loadCatalogProviderKeys(q: Query, gtins: Iterable<string | null | undefined>): Promise<Map<string, string[]>> {
  const forms = gtinForms(gtins);
  const out = new Map<string, Set<string>>();
  for (let i = 0; i < forms.length; i += CHUNK) {
    const rows = await q<{ gtin: string | null; providerKey: string | null }>(
      `SELECT m."gtin", m."providerKey" FROM "VariantMapping" m WHERE m."gtin" = ANY($1::text[]) AND m."providerKey" IS NOT NULL`,
      [forms.slice(i, i + CHUNK)]
    );
    for (const r of rows) {
      const k = gtinKey(r.gtin);
      const pk = String(r.providerKey ?? "").trim();
      if (!k || !pk) continue;
      if (!out.has(k)) out.set(k, new Set());
      out.get(k)!.add(pk);
    }
  }
  return new Map([...out].map(([k, v]) => [k, [...v].sort()]));
}
