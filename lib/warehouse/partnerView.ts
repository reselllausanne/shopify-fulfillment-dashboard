import { Prisma } from "@prisma/client";
import { classifyScan, toCsv, unitShortRef } from "./codes";
import type { WarehouseConn } from "./db";
import { getDepositorCode } from "./depositorCodes";
import { invalid, notFound } from "./errors";
import { effectiveCommissionRate } from "./pricing";
import { saleChannelLabel } from "./sales";

/**
 * Partner-facing read model ("Accueil", "Mon stock").
 *
 * Isolation is applied HERE, on the server, in every query: `ownerPartnerId = <session partner>`
 * AND `ownerKind = 'PARTNER'`. The partner id always comes from the verified session, never from
 * a request parameter. Lists, detail, counters and exports share the same predicate.
 *
 * Whitelisted fields only. Never exposed: rack address / location code, other owners, operators,
 * stations, internal notes, costs and margin, customer data. The site (code + name) is shown.
 * A foreign unit id and an unknown one give the same NOT_FOUND.
 */

export type PartnerUnitStatus =
  | "STORED"
  | "SALE_AUTHORIZED"
  | "BLOCKED"
  | "IN_TRANSIT"
  | "CHECKING"
  /** Sold, its order arrived, the parcel is being prepared (an active sale reservation, rule of 2026-12-25). */
  | "RESERVED"
  | "SOLD"
  | "OUT";

/**
 * What the depositor reads. A pair of an accepted depositor (partner active + deposit agreement ACTIVE) is sold as soon
 * as its control is passed and he entered a price (lib/warehouse/pairChoice): there is no per-pair sale authorisation
 * and no « stockage seul » for these pairs any more.
 *   SALE_AUTHORIZED  « En vente »     accepted, control passed, not blocked, a validated CHF price above zero
 *   STORED           « Prix à saisir » accepted, control passed, not blocked, no price yet
 *   BLOCKED          « Retenue »      control pending or failed, sale blocked, or the deposit agreement is not active
 * The keys are kept (APIs, filters, links); only the meaning and the words changed.
 */
const STATUS_LABELS: Record<PartnerUnitStatus, string> = {
  STORED: "Prix à saisir",
  SALE_AUTHORIZED: "En vente",
  BLOCKED: "Retenue",
  IN_TRANSIT: "En transfert entre sites",
  CHECKING: "Localisation en vérification",
  RESERVED: "Vendue, en préparation",
  SOLD: "Vendue",
  OUT: "Sortie du stock",
};

export const partnerStatusLabel = (status: string): string => STATUS_LABELS[status as PartnerUnitStatus] ?? "Statut à préciser";

/**
 * One readable status from the independent internal states. `accepted`: the partner is active and an agreement is
 * ACTIVE; `priced`: a validated CHF price above zero exists for the pair. Same rule as STATUS_SQL below.
 */
export function partnerUnitStatus(u: {
  presence: string;
  qcState: string;
  saleState: string;
  outReason?: string | null;
  accepted: boolean;
  priced: boolean;
  /** An active sale reservation: its order arrived. */
  reserved?: boolean;
}): PartnerUnitStatus {
  if (u.presence === "OUT") return u.outReason === "SOLD" ? "SOLD" : "OUT";
  if (u.presence === "IN_TRANSIT" || u.presence === "THIRD_PARTY") return "IN_TRANSIT";
  if (u.presence === "MISSING") return "CHECKING";
  if (u.reserved) return "RESERVED";
  if (u.qcState !== "PASSED" || u.saleState === "BLOCKED") return "BLOCKED";
  if (!u.accepted) return "BLOCKED";
  return u.priced ? "SALE_AUTHORIZED" : "STORED";
}

const STATUS_SQL = Prisma.sql`
  CASE
    WHEN u."presence" = 'OUT' AND u."outReason" = 'SOLD' THEN 'SOLD'
    WHEN u."presence" = 'OUT' THEN 'OUT'
    WHEN u."presence" IN ('IN_TRANSIT', 'THIRD_PARTY') THEN 'IN_TRANSIT'
    WHEN u."presence" = 'MISSING' THEN 'CHECKING'
    WHEN EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE') THEN 'RESERVED'
    WHEN u."qcState" <> 'PASSED' OR u."saleState" = 'BLOCKED' THEN 'BLOCKED'
    WHEN NOT EXISTS (
      SELECT 1 FROM "Partner" pa JOIN "WarehouseDepositAgreement" ag ON ag."partnerId" = pa."id" AND ag."status" = 'ACTIVE'
      WHERE pa."id" = u."ownerPartnerId" AND pa."active"
    ) THEN 'BLOCKED'
    WHEN EXISTS (
      SELECT 1 FROM "WarehouseUnitPrice" pr
      WHERE pr."unitId" = u."id" AND pr."itemId" = u."itemId" AND pr."status" = 'VALIDATED' AND pr."publicPrice" > 0 AND pr."currency" = 'CHF'
    ) THEN 'SALE_AUTHORIZED'
    ELSE 'STORED'
  END`;

// A scan removed from its lot before closing (movement VOID_SCAN) was never a pair of the depositor's: it must not
// show up in his stock, his counts or his « sorties ».
const owned = (partnerId: string) =>
  Prisma.sql`u."ownerPartnerId" = ${partnerId} AND u."ownerKind" = 'PARTNER' AND NOT EXISTS (SELECT 1 FROM "WarehouseMovement" vm WHERE vm."unitId" = u."id" AND vm."type" = 'VOID_SCAN')`;

/** The channel status is the application's business (env switches of the channel modules): it hands a reader over. */
export type PartnerChannelView = { id: string; name: string; active: boolean; note: string };
/** `countPublished`: a channel really publishes the depositor pairs, so the summary counts the ones that qualify. */
type ChannelStatus = { channels: PartnerChannelView[]; publishedReason: string; countPublished?: boolean };
const NO_CHANNELS: ChannelStatus = { channels: [], publishedReason: "Aucune publication sur un canal de vente n'est active pour le stock en dépôt à ce stade." };
let channelStatusReader: (() => ChannelStatus) | null = null;
export function setChannelStatusReader(fn: (() => ChannelStatus) | null): void {
  channelStatusReader = fn;
}

export type PartnerStockSummary = {
  /** W-52: the depositor code printed on the labels of this partner's pairs (read-only for the partner). */
  depositorCode: string | null;
  /** Pairs physically held for the partner (present, in control or on the shelf). */
  held: number;
  /** « Prix à saisir »: accepted, controlled, no price yet. */
  stored: number;
  /** « En vente »: accepted, controlled, priced. */
  saleAuthorized: number;
  /** « Retenue »: control pending or failed, sale blocked, agreement not active. */
  blocked: number;
  /** « Vendue, en préparation »: the order arrived, the parcel is not gone yet. */
  reserved: number;
  inTransit: number;
  checking: number;
  /** No per-channel count is kept: null + the reason, never an invented number. */
  /** Pairs on sale on a live channel right now; null while no channel publishes the depositor stock. */
  published: number | null;
  publishedReason: string;
  /** The sales channels and whether the depositor's priced pairs are published there today. */
  channels: PartnerChannelView[];
  pricedUnits: number;
  /** Sum of validated public prices of held pairs, per currency. */
  publicValue: { currency: string; amount: string; units: number }[];
  /** Sum of the seller nets of held pairs (what the depositor receives), per currency. */
  payoutValue: { currency: string; amount: string; units: number }[];
  /** Terms of the active agreement, to show the estimated payout of a typed price (null = no agreement). A commission the agreement does not state is the 10 % default. */
  terms: { commissionRate: number | null; fixedFee: number | null } | null;
  sites: { siteCode: string; siteName: string; held: number }[];
  openRequests: number;
  lastReceivedAt: string | null;
};

export async function getPartnerStockSummary(conn: WarehouseConn, partnerId: string): Promise<PartnerStockSummary> {
  const counts = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT count(*) FILTER (WHERE u."presence" = 'PRESENT')::int AS "held",
           count(*) FILTER (WHERE s.st = 'STORED')::int AS "stored",
           count(*) FILTER (WHERE s.st = 'SALE_AUTHORIZED')::int AS "saleAuthorized",
           count(*) FILTER (WHERE s.st = 'BLOCKED')::int AS "blocked",
           count(*) FILTER (WHERE s.st = 'RESERVED')::int AS "reserved",
           count(*) FILTER (WHERE s.st = 'IN_TRANSIT')::int AS "inTransit",
           count(*) FILTER (WHERE s.st = 'CHECKING')::int AS "checking",
           max(u."receivedAt") AS "lastReceivedAt"
    FROM "WarehouseUnit" u CROSS JOIN LATERAL (SELECT ${STATUS_SQL} AS st) s
    WHERE ${owned(partnerId)} AND u."presence" <> 'OUT'`);
  const value = await conn.$queryRaw<{ currency: string; amount: string; units: number }[]>(Prisma.sql`
    SELECT v."currency", sum(v."publicPrice")::text AS "amount", count(*)::int AS "units"
    FROM "WarehouseUnit" u JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED' AND v."publicPrice" IS NOT NULL
    WHERE ${owned(partnerId)} AND u."presence" = 'PRESENT' GROUP BY v."currency" ORDER BY v."currency"`);
  const payout = await conn.$queryRaw<{ currency: string; amount: string; units: number }[]>(Prisma.sql`
    SELECT v."currency", sum(v."sellerNet")::text AS "amount", count(*)::int AS "units"
    FROM "WarehouseUnit" u JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED' AND v."sellerNet" IS NOT NULL
    WHERE ${owned(partnerId)} AND u."presence" = 'PRESENT' GROUP BY v."currency" ORDER BY v."currency"`);
  const sites = await conn.$queryRaw<{ siteCode: string; siteName: string; held: number }[]>(Prisma.sql`
    SELECT s."code" AS "siteCode", s."name" AS "siteName", count(*)::int AS "held"
    FROM "WarehouseUnit" u JOIN "WarehouseSite" s ON s."id" = u."currentSiteId"
    WHERE ${owned(partnerId)} AND u."presence" = 'PRESENT' GROUP BY s."code", s."name" ORDER BY s."code"`);
  const requests = await conn.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehousePartnerRequest" WHERE "partnerId" = ${partnerId} AND "status" = 'OPEN'`);
  const c = counts[0];
  const channelStatus = channelStatusReader?.() ?? NO_CHANNELS;
  // What the channel mirror publishes (lib/warehouseChannelStock/plan.ts unitSkipReason): on the shelf, accepted
  // (active partner, ACTIVE agreement), controlled, not blocked, a validated CHF price, new, box fine, a barcode, not reserved.
  const published = channelStatus.countPublished
    ? (
        await conn.$queryRaw<{ n: number }[]>(Prisma.sql`
          SELECT count(*)::int AS n
          FROM "WarehouseUnit" u JOIN "WarehouseItem" i ON i."id" = u."itemId"
          CROSS JOIN LATERAL (SELECT ${STATUS_SQL} AS st) s
          WHERE ${owned(partnerId)} AND u."presence" = 'PRESENT' AND s.st = 'SALE_AUTHORIZED'
            AND u."condition" = 'NEW' AND u."boxCondition" NOT IN ('DAMAGED', 'MISSING')
            AND i."status" = 'ACTIVE'
            AND (nullif(i."gtin", '') IS NOT NULL OR EXISTS (SELECT 1 FROM "WarehouseItemAlias" al WHERE al."itemId" = i."id" AND al."namespace" = 'GTIN'))
            AND NOT EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE')`)
      )[0].n
    : null;
  const agr = await conn.$queryRaw<{ commissionRate: string | null; fixedFee: string | null }[]>(Prisma.sql`
    SELECT "commissionRate"::text AS "commissionRate", "fixedFee"::text AS "fixedFee" FROM "WarehouseDepositAgreement"
    WHERE "partnerId" = ${partnerId} AND "status" = 'ACTIVE' LIMIT 1`);
  return {
    depositorCode: await getDepositorCode(conn, partnerId),
    held: c.held,
    stored: c.stored,
    saleAuthorized: c.saleAuthorized,
    blocked: c.blocked,
    reserved: c.reserved,
    inTransit: c.inTransit,
    checking: c.checking,
    published,
    publishedReason: channelStatus.publishedReason,
    channels: channelStatus.channels,
    pricedUnits: value.reduce((n, v) => n + v.units, 0),
    publicValue: value,
    payoutValue: payout,
    terms: agr[0] ? { commissionRate: effectiveCommissionRate({ commissionRate: agr[0].commissionRate === null ? null : Number(agr[0].commissionRate) }), fixedFee: agr[0].fixedFee === null ? null : Number(agr[0].fixedFee) } : null,
    sites,
    openRequests: requests[0].n,
    lastReceivedAt: c.lastReceivedAt ? new Date(c.lastReceivedAt).toISOString() : null,
  };
}

export type PartnerUnitRow = {
  id: string;
  shortRef: string;
  itemId: string;
  itemName: string;
  itemBrand: string | null;
  itemStyleCode: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  itemGtin: string | null;
  condition: string;
  boxCondition: string;
  status: PartnerUnitStatus;
  statusLabel: string;
  siteCode: string | null;
  siteName: string | null;
  receivedAt: string;
  currency: string | null;
  publicPrice: string | null;
  sellerNet: string | null;
};

const PARTNER_UNIT_SELECT = Prisma.sql`
  SELECT u."id", u."itemId", i."name" AS "itemName", i."brand" AS "itemBrand", i."styleCode" AS "itemStyleCode",
         i."sizeLabel" AS "itemSizeLabel", i."imageUrl" AS "itemImageUrl", i."gtin" AS "itemGtin",
         u."condition", u."boxCondition", ${STATUS_SQL} AS "status", s."code" AS "siteCode", s."name" AS "siteName", u."receivedAt",
         v."currency", v."publicPrice"::text AS "publicPrice", v."sellerNet"::text AS "sellerNet"
  FROM "WarehouseUnit" u
  JOIN "WarehouseItem" i ON i."id" = u."itemId"
  LEFT JOIN "WarehouseSite" s ON s."id" = u."currentSiteId"
  LEFT JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED'`;

const toPartnerUnit = (r: any): PartnerUnitRow => ({
  ...r,
  shortRef: unitShortRef(r.id),
  statusLabel: partnerStatusLabel(r.status),
  receivedAt: new Date(r.receivedAt).toISOString(),
});

export type PartnerUnitFilters = {
  search?: string;
  status?: PartnerUnitStatus;
  itemId?: string;
  includeOut?: boolean;
  /** Only pairs that have (PRICED) or lack (UNPRICED) a validated public price. */
  priced?: "PRICED" | "UNPRICED";
};

function partnerFilters(partnerId: string, f: PartnerUnitFilters): Prisma.Sql[] {
  const where: Prisma.Sql[] = [owned(partnerId)];
  if (f.status) where.push(Prisma.sql`${STATUS_SQL} = ${f.status}`);
  else if (!f.includeOut) where.push(Prisma.sql`u."presence" <> 'OUT'`);
  if (f.itemId) where.push(Prisma.sql`u."itemId" = ${f.itemId}`);
  if (f.priced) {
    const has = Prisma.sql`EXISTS (SELECT 1 FROM "WarehouseUnitPrice" pv WHERE pv."unitId" = u."id" AND pv."status" = 'VALIDATED' AND pv."publicPrice" IS NOT NULL)`;
    where.push(f.priced === "PRICED" ? has : Prisma.sql`NOT ${has}`);
  }
  const q = String(f.search ?? "").trim();
  if (q) {
    const scan = classifyScan(q);
    const hex = q.toLowerCase().replace(/[^0-9a-f]/g, "");
    if (scan.kind === "GTIN") {
      where.push(Prisma.sql`u."itemId" IN (SELECT "itemId" FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "value" = ${scan.gtin})`);
    } else if (/^[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}$/.test(q)) {
      where.push(Prisma.sql`u."id" LIKE ${`${hex}%`}`);
    } else {
      for (const t of q.toLowerCase().replace(/[%_\\]/g, "").split(/\s+/).filter(Boolean).slice(0, 6)) {
        where.push(Prisma.sql`i."searchText" LIKE ${`%${t}%`}`);
      }
    }
  }
  return where;
}

export async function listPartnerUnits(
  conn: WarehouseConn,
  partnerId: string,
  input: PartnerUnitFilters & { limit?: number; cursor?: string | null }
): Promise<{ items: PartnerUnitRow[]; nextCursor: string | null }> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const where = partnerFilters(partnerId, input);
  if (input.cursor) {
    const [at, id] = input.cursor.split("|");
    const date = new Date(at);
    if (!Number.isNaN(date.getTime()) && id) where.push(Prisma.sql`(u."receivedAt", u."id") < (${date}, ${id})`);
  }
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    ${PARTNER_UNIT_SELECT} WHERE ${Prisma.join(where, " AND ")} ORDER BY u."receivedAt" DESC, u."id" DESC LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toPartnerUnit),
    nextCursor: rows.length > limit && last ? `${new Date(last.receivedAt).toISOString()}|${last.id}` : null,
  };
}

export type PartnerItemGroup = {
  itemId: string;
  itemName: string;
  itemBrand: string | null;
  itemStyleCode: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  quantity: number;
  stored: number;
  saleAuthorized: number;
  blocked: number;
  currency: string | null;
  minPublicPrice: string | null;
  maxPublicPrice: string | null;
  minSellerNet: string | null;
  maxSellerNet: string | null;
};

/** "Groupé par modèle et pointure": quantities per variant. */
export async function listPartnerStockByItem(
  conn: WarehouseConn,
  partnerId: string,
  input: PartnerUnitFilters & { limit?: number; offset?: number }
): Promise<{ items: PartnerItemGroup[]; hasMore: boolean }> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const offset = Math.max(0, input.offset ?? 0);
  const where = partnerFilters(partnerId, input);
  const rows = await conn.$queryRaw<PartnerItemGroup[]>(Prisma.sql`
    SELECT u."itemId", i."name" AS "itemName", i."brand" AS "itemBrand", i."styleCode" AS "itemStyleCode", i."sizeLabel" AS "itemSizeLabel",
           i."imageUrl" AS "itemImageUrl", count(*)::int AS "quantity",
           count(*) FILTER (WHERE s.st = 'STORED')::int AS "stored",
           count(*) FILTER (WHERE s.st = 'SALE_AUTHORIZED')::int AS "saleAuthorized",
           count(*) FILTER (WHERE s.st IN ('BLOCKED', 'CHECKING'))::int AS "blocked",
           max(v."currency") AS "currency", min(v."publicPrice")::text AS "minPublicPrice", max(v."publicPrice")::text AS "maxPublicPrice",
           min(v."sellerNet")::text AS "minSellerNet", max(v."sellerNet")::text AS "maxSellerNet"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    CROSS JOIN LATERAL (SELECT ${STATUS_SQL} AS st) s
    LEFT JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED'
    WHERE ${Prisma.join(where, " AND ")}
    GROUP BY u."itemId", i."name", i."brand", i."styleCode", i."sizeLabel", i."imageUrl"
    ORDER BY i."name", i."sizeLabel", u."itemId" LIMIT ${limit + 1} OFFSET ${offset}`);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

export type PartnerUnitDetail = PartnerUnitRow & {
  conditionNote: null;
  /** Partner-safe milestones only (no address, operator or internal reason). */
  timeline: { at: string; label: string }[];
  requests: { id: string; type: string; status: string; message: string; response: string | null; createdAt: string }[];
};

const TIMELINE_LABELS: Record<string, string> = {
  RECEIVE: "Reçue au dépôt",
  STOCK_TAKE: "Relevée au dépôt",
  PUTAWAY: "Rangée en stock",
  TRANSFER_OUT: "Départ en transfert",
  TRANSFER_IN: "Arrivée sur site",
  OUT: "Sortie du stock",
};

export async function getPartnerUnit(conn: WarehouseConn, partnerId: string, unitId: string): Promise<PartnerUnitDetail> {
  const id = String(unitId ?? "").toLowerCase();
  const rows = /^[0-9a-f-]{36}$/.test(id)
    ? await conn.$queryRaw<any[]>(Prisma.sql`${PARTNER_UNIT_SELECT} WHERE ${owned(partnerId)} AND u."id" = ${id}`)
    : [];
  // Same answer for "not yours" and "does not exist".
  if (!rows[0]) throw notFound("Paire");
  const movements = await conn.$queryRaw<{ type: string; changes: any; createdAt: Date }[]>(Prisma.sql`
    SELECT m."type", m."changes", m."createdAt" FROM "WarehouseMovement" m
    WHERE m."unitId" = ${id} AND m."type" IN ('RECEIVE', 'STOCK_TAKE', 'PUTAWAY', 'TRANSFER_OUT', 'TRANSFER_IN', 'OUT', 'QC', 'SALE_STATE')
    ORDER BY m."seq" DESC LIMIT 50`);
  const timeline: { at: string; label: string }[] = [];
  let putawaySeen = false;
  for (const m of movements) {
    let label: string | null = TIMELINE_LABELS[m.type] ?? null;
    if (m.type === "PUTAWAY") {
      if (putawaySeen) continue; // internal re-shelving is not a partner event
      putawaySeen = true;
    }
    if (m.type === "QC") {
      const to = m.changes?.qcState?.[1];
      label = to === "PASSED" ? "Contrôle validé" : to === "QUARANTINE" ? "Mise en vérification" : null;
    }
    if (m.type === "SALE_STATE") {
      const to = m.changes?.saleState?.[1];
      // Only a block is news to the depositor: « Autorisée » / « stockage seul » no longer decide whether a pair is sold.
      label = to === "BLOCKED" ? "Vente suspendue" : null;
    }
    if (label) timeline.push({ at: new Date(m.createdAt).toISOString(), label });
  }
  const requests = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT "id", "type", "status", "message", "response", "createdAt" FROM "WarehousePartnerRequest"
    WHERE "partnerId" = ${partnerId} AND "unitId" = ${id} ORDER BY "createdAt" DESC LIMIT 20`);
  return {
    ...toPartnerUnit(rows[0]),
    conditionNote: null,
    timeline,
    requests: requests.map((r) => ({ ...r, createdAt: new Date(r.createdAt).toISOString() })),
  };
}

const CONDITION_FR: Record<string, string> = { NEW: "Neuf", USED: "Porté", DAMAGED: "Abîmé", UNKNOWN: "À contrôler" };
const BOX_FR: Record<string, string> = { GOOD: "Bonne", DAMAGED: "Abîmée", MISSING: "Sans boîte", UNKNOWN: "À contrôler" };

/**
 * CSV statement of the partner's stock — same predicate and same whitelist as the list, built
 * at request time (no stored file, no shareable link). Cells are formula-safe (C24).
 */
export async function exportPartnerStockCsv(
  conn: WarehouseConn,
  partnerId: string,
  filters: PartnerUnitFilters = {},
  maxRows = 50_000
): Promise<{ csv: string; rows: number }> {
  const out: unknown[][] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: { items: PartnerUnitRow[]; nextCursor: string | null } = await listPartnerUnits(conn, partnerId, { ...filters, limit: 200, cursor });
    for (const u of page.items) {
      out.push([
        u.shortRef,
        u.itemBrand ?? "",
        u.itemName,
        u.itemStyleCode ?? "",
        u.itemSizeLabel ?? "",
        u.itemGtin ?? "",
        CONDITION_FR[u.condition] ?? u.condition,
        BOX_FR[u.boxCondition] ?? u.boxCondition,
        u.statusLabel,
        u.siteCode ?? "",
        u.receivedAt.slice(0, 10),
        u.publicPrice ?? "",
        u.sellerNet ?? "",
        u.currency ?? "",
      ]);
    }
    // A statement is complete or absent: never a file that silently leaves pairs out (C38).
    if (out.length > maxRows) {
      throw invalid(`Export limité à ${maxRows.toLocaleString("fr-CH")} lignes. Filtrer par statut ou par recherche, puis exporter chaque partie.`, { maxRows });
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  const csv = toCsv(
    ["Référence", "Marque", "Modèle", "Référence fabricant", "Pointure", "GTIN", "État", "Boîte", "Statut", "Site", "Reçue le", "Prix public", "Net vendeur", "Devise"],
    out
  );
  return { csv, rows: out.length };
}

export type PartnerSaleRow = {
  id: string;
  shortRef: string;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  itemImageUrl: string | null;
  soldAt: string;
  /** Sales channel, only when the exit was recorded with the standard sale wording. */
  channel: string | null;
  /** dd.mm.yyyy of the order, same condition. */
  orderDate: string | null;
  /** Sold, the order arrived, the parcel is not gone yet (« en préparation »). */
  pending: boolean;
};

/** The only part of an exit reason a depositor may read: channel and order date, nothing free-form. */
const SALE_REASON = /^Vente ([A-Za-z]{3,20}) du (\d{2}\.\d{2}\.\d{4})$/;

const ddmmyyyy = (v: unknown): string | null => {
  const t = Date.parse(String(v ?? ""));
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
};

/**
 * Sold pairs of the depositor, newest first: first the ones whose order arrived and whose parcel is being prepared
 * (active sale reservation, made at the order since 2026-12-25), then the ones that left. No amount here.
 */
export async function listPartnerSales(conn: WarehouseConn, partnerId: string): Promise<{ items: PartnerSaleRow[] }> {
  const pending = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT u."id", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
           i."imageUrl" AS "itemImageUrl", a."createdAt", a."channel", a."terms"->>'orderDate' AS "orderDate"
    FROM "WarehouseSaleAllocation" a
    JOIN "WarehouseUnit" u ON u."id" = a."unitId"
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    WHERE a."status" = 'ACTIVE' AND ${owned(partnerId)} AND u."presence" = 'PRESENT'
    ORDER BY a."createdAt" DESC LIMIT 200`);
  const preparing: PartnerSaleRow[] = pending.map(({ createdAt, channel, orderDate, ...r }) => ({
    ...r,
    shortRef: unitShortRef(r.id),
    soldAt: new Date(createdAt).toISOString(),
    channel: channel ? saleChannelLabel(String(channel)) : null,
    orderDate: ddmmyyyy(orderDate),
    pending: true,
  }));
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT u."id", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
           i."imageUrl" AS "itemImageUrl", u."outAt",
           (SELECT m."reason" FROM "WarehouseMovement" m WHERE m."unitId" = u."id" AND m."type" = 'OUT'
             ORDER BY m."seq" DESC LIMIT 1) AS "reason"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    WHERE ${owned(partnerId)} AND u."presence" = 'OUT' AND u."outReason" = 'SOLD'
    ORDER BY u."outAt" DESC, u."id" DESC LIMIT 200`);
  const left: PartnerSaleRow[] = rows.map(({ reason, outAt, ...r }) => {
    const sale = SALE_REASON.exec(String(reason ?? ""));
    return { ...r, shortRef: unitShortRef(r.id), soldAt: new Date(outAt).toISOString(), channel: sale?.[1] ?? null, orderDate: sale?.[2] ?? null, pending: false };
  });
  return { items: [...preparing, ...left] };
}
