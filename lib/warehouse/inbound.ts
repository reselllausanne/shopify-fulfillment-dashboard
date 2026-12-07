import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { addBatchLinesTx, createBatch, setBatchStatus } from "./batches";
import { normalizeGtin } from "./codes";
import { withTx, type WarehouseConn, type WarehouseDb } from "./db";
import { conflict, invalid, notFound } from "./errors";
import { assertWritesEnabled } from "./operations";
import type { ActorContext } from "./types";

/**
 * Shipments announced by a depositor.
 *
 * The depositor says what he sends (models, sizes, quantities) and how (carrier, tracking, date). The
 * warehouse opens a reception from it: the lines become the batch's expected lines, so each scanned box is
 * matched to its line and gaps show up on their own. Only the depositor creates a shipment, and only he sees
 * his: every query is filtered by the session partner. An announced shipment can be cancelled until the
 * warehouse opens the reception; after that, the reception is the warehouse's.
 */

export type InboundLineInput = { itemId?: string | null; gtin?: string | null; description?: string | null; sizeLabel?: string | null; imageUrl?: string | null; qty: number };

export type InboundShipmentInput = {
  partnerId: string;
  /** Target site. Default: the first active site (the depositor does not choose the warehouse). */
  siteId?: string | null;
  carrier?: string | null;
  trackingNumber?: string | null;
  shipDate?: string | null;
  note?: string | null;
  lines: InboundLineInput[];
};

export type InboundStatus = "ANNOUNCED" | "RECEIVING" | "RECEIVED" | "CANCELLED";

export type InboundLineView = { id: string; lineNo: number; gtin: string | null; description: string | null; sizeLabel: string | null; imageUrl: string | null; qty: number; received: number | null };

export type InboundShipmentView = {
  id: string;
  reference: string;
  status: InboundStatus;
  partnerId: string;
  partnerName: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  shipDate: string | null;
  note: string | null;
  batchId: string | null;
  createdAt: string;
  totalExpected: number;
  /** Null while no reception is open. */
  totalReceived: number | null;
  lines: InboundLineView[];
};

const clean = (v: unknown, max: number): string | null => {
  const t = typeof v === "string" ? v.trim().slice(0, max) : "";
  return t || null;
};

export async function createInboundShipment(db: WarehouseDb, input: InboundShipmentInput): Promise<InboundShipmentView> {
  assertWritesEnabled();
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (lines.length === 0) throw invalid("Ajoutez au moins une paire à l'envoi.");
  if (lines.length > 200) throw invalid("200 lignes au maximum par envoi.");
  const prepared = lines.map((l, i) => {
    const gtin = l.gtin ? normalizeGtin(String(l.gtin)) : null;
    if (l.gtin && !gtin) throw invalid(`Ligne ${i + 1} : GTIN invalide (8 à 14 chiffres).`);
    const description = clean(l.description, 300);
    if (!gtin && !l.itemId && !description) throw invalid(`Ligne ${i + 1} : indiquez le modèle ou le GTIN.`);
    const qty = Number(l.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000) throw invalid(`Ligne ${i + 1} : quantité entre 1 et 1000.`);
    return { itemId: l.itemId ? String(l.itemId) : null, gtin, description, sizeLabel: clean(l.sizeLabel, 40), imageUrl: clean(l.imageUrl, 500), qty };
  });
  if (prepared.reduce((n, l) => n + l.qty, 0) > 5000) throw invalid("5000 paires au maximum par envoi.");
  let shipDate: string | null = null;
  if (input.shipDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.shipDate) || Number.isNaN(new Date(input.shipDate).getTime())) throw invalid("Date d'envoi invalide.");
    shipDate = input.shipDate;
  }
  const id = await withTx(db, async (tx) => {
    const partner = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Partner" WHERE "id" = ${input.partnerId} AND "active" = true`);
    if (!partner[0]) throw notFound("Partenaire");
    const site = await tx.$queryRaw<{ id: string; code: string; localDay: string }[]>(Prisma.sql`
      SELECT "id", "code", to_char(now() AT TIME ZONE "timezone", 'YYYYMMDD') AS "localDay" FROM "WarehouseSite" WHERE "status" = 'ACTIVE' ${input.siteId ? Prisma.sql`AND "id" = ${input.siteId}` : Prisma.empty} ORDER BY "code" LIMIT 1`);
    if (!site[0]) throw conflict("LOCATION_NOT_USABLE", "Aucun entrepôt n'accepte d'envoi pour l'instant.");
    const prefix = `ENV-${site[0].code}-${site[0].localDay}`;
    const shipmentId = randomUUID();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const n = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM "WarehouseInboundShipment" WHERE "reference" LIKE ${`${prefix}-%`}`);
      const reference = `${prefix}-${String(n[0].n + 1 + attempt).padStart(3, "0")}`;
      const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO "WarehouseInboundShipment" ("id", "partnerId", "siteId", "reference", "carrier", "trackingNumber", "shipDate", "note")
        VALUES (${shipmentId}, ${input.partnerId}, ${site[0].id}, ${reference}, ${clean(input.carrier, 60)}, ${clean(input.trackingNumber, 80)},
                ${shipDate}::date, ${clean(input.note, 500)})
        ON CONFLICT ("reference") DO NOTHING RETURNING "id"`);
      if (inserted[0]) {
        let lineNo = 0;
        for (const l of prepared) {
          lineNo += 1;
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO "WarehouseInboundLine" ("id", "shipmentId", "lineNo", "itemId", "gtin", "description", "sizeLabel", "imageUrl", "qty")
            VALUES (${randomUUID()}, ${shipmentId}, ${lineNo}, ${l.itemId}, ${l.gtin}, ${l.description}, ${l.sizeLabel}, ${l.imageUrl}, ${l.qty})`);
        }
        return shipmentId;
      }
    }
    throw conflict("CONFLICT", "Référence d'envoi déjà prise : réessayez.");
  });
  return (await listInboundShipments(db, { partnerId: input.partnerId, id }))[0];
}

type ShipmentRow = {
  id: string; reference: string; status: string; partnerId: string; partnerName: string | null; carrier: string | null; trackingNumber: string | null;
  shipDate: Date | null; note: string | null; batchId: string | null; createdAt: Date; batchStatus: string | null;
};

/** Partner scope (`partnerId`) or warehouse scope (`staff: true`, optional status / site). */
export async function listInboundShipments(
  conn: WarehouseConn,
  f: { partnerId?: string; id?: string; staff?: boolean; siteId?: string; status?: InboundStatus; limit?: number }
): Promise<InboundShipmentView[]> {
  if (!f.partnerId && !f.staff) throw invalid("Portée de la liste manquante.");
  const where: Prisma.Sql[] = [];
  if (f.partnerId) where.push(Prisma.sql`s."partnerId" = ${f.partnerId}`);
  if (f.id) where.push(Prisma.sql`s."id" = ${f.id}`);
  if (f.siteId) where.push(Prisma.sql`s."siteId" = ${f.siteId}`);
  if (f.status === "RECEIVED") where.push(Prisma.sql`b."status" = 'CLOSED'`);
  else if (f.status === "RECEIVING") where.push(Prisma.sql`s."status" = 'RECEIVING' AND coalesce(b."status", '') <> 'CLOSED'`);
  else if (f.status) where.push(Prisma.sql`s."status" = ${f.status}`);
  const rows = await conn.$queryRaw<ShipmentRow[]>(Prisma.sql`
    SELECT s."id", s."reference", s."status", s."partnerId", p."name" AS "partnerName", s."carrier", s."trackingNumber", s."shipDate", s."note",
           s."batchId", s."createdAt", b."status" AS "batchStatus"
    FROM "WarehouseInboundShipment" s
    LEFT JOIN "Partner" p ON p."id" = s."partnerId"
    LEFT JOIN "WarehouseBatch" b ON b."id" = s."batchId"
    ${where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty}
    ORDER BY s."createdAt" DESC LIMIT ${Math.min(200, f.limit ?? 100)}`);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const lines = await conn.$queryRaw<(Omit<InboundLineView, "received"> & { shipmentId: string; received: number | null })[]>(Prisma.sql`
    SELECT l."shipmentId", l."id", l."lineNo", l."gtin", l."description", l."sizeLabel", l."imageUrl", l."qty",
           bl."receivedQty" AS "received"
    FROM "WarehouseInboundLine" l
    JOIN "WarehouseInboundShipment" s ON s."id" = l."shipmentId"
    LEFT JOIN "WarehouseBatchLine" bl ON bl."batchId" = s."batchId" AND bl."externalRef" = l."id"
    WHERE l."shipmentId" IN (${Prisma.join(ids)}) ORDER BY l."shipmentId", l."lineNo"`);
  return rows.map((r) => {
    const own = lines.filter((l) => l.shipmentId === r.id).map(({ shipmentId: _s, ...l }) => ({ ...l, received: r.batchId ? l.received ?? 0 : null }));
    const status: InboundStatus = r.status === "CANCELLED" ? "CANCELLED" : r.batchStatus === "CLOSED" ? "RECEIVED" : (r.status as InboundStatus);
    return {
      id: r.id,
      reference: r.reference,
      status,
      partnerId: r.partnerId,
      partnerName: r.partnerName,
      carrier: r.carrier,
      trackingNumber: r.trackingNumber,
      shipDate: r.shipDate ? new Date(r.shipDate).toISOString().slice(0, 10) : null,
      note: r.note,
      batchId: r.batchId,
      createdAt: new Date(r.createdAt).toISOString(),
      totalExpected: own.reduce((n, l) => n + l.qty, 0),
      totalReceived: r.batchId ? own.reduce((n, l) => n + (l.received ?? 0), 0) : null,
      lines: own,
    };
  });
}

/** The depositor withdraws an announcement. Only before the warehouse has opened the reception. */
export async function cancelInboundShipment(db: WarehouseDb, partnerId: string, shipmentId: string): Promise<{ id: string; status: "CANCELLED" }> {
  assertWritesEnabled();
  const done = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    UPDATE "WarehouseInboundShipment" SET "status" = 'CANCELLED', "updatedAt" = now()
    WHERE "id" = ${shipmentId} AND "partnerId" = ${partnerId} AND "status" = 'ANNOUNCED' RETURNING "id"`);
  if (done[0]) return { id: done[0].id, status: "CANCELLED" };
  const exists = await db.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT "status" FROM "WarehouseInboundShipment" WHERE "id" = ${shipmentId} AND "partnerId" = ${partnerId}`);
  if (!exists[0]) throw notFound("Envoi");
  if (exists[0].status === "CANCELLED") return { id: shipmentId, status: "CANCELLED" };
  throw conflict("CONFLICT", "L'entrepôt a déjà ouvert la réception de cet envoi : écrivez-nous pour le modifier.");
}

/**
 * The warehouse opens the reception of an announced shipment: a deposit batch for the partner, with the
 * announced lines as expected lines. Claimed atomically (two people cannot open it twice); undone on failure.
 */
export async function openInboundReception(db: WarehouseDb, shipmentId: string, ctx: ActorContext, receivingLocationId?: string | null): Promise<InboundShipmentView> {
  assertWritesEnabled();
  const claimed = await db.$queryRaw<{ id: string; partnerId: string; siteId: string; reference: string; carrier: string | null; trackingNumber: string | null }[]>(Prisma.sql`
    UPDATE "WarehouseInboundShipment" SET "status" = 'RECEIVING', "updatedAt" = now()
    WHERE "id" = ${shipmentId} AND "status" = 'ANNOUNCED'
    RETURNING "id", "partnerId", "siteId", "reference", "carrier", "trackingNumber"`);
  const s = claimed[0];
  if (!s) {
    const cur = await db.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT "status" FROM "WarehouseInboundShipment" WHERE "id" = ${shipmentId}`);
    if (!cur[0]) throw notFound("Envoi");
    throw conflict("CONFLICT", cur[0].status === "CANCELLED" ? "Envoi annulé par le déposant." : "La réception de cet envoi est déjà ouverte.");
  }
  let batchId: string | null = null;
  try {
    let zone = receivingLocationId ?? null;
    if (!zone) {
      const z = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM "WarehouseLocation" WHERE "siteId" = ${s.siteId} AND "kind" = 'RECEIVING' AND "status" = 'ACTIVE' ORDER BY "code" LIMIT 1`);
      zone = z[0]?.id ?? null;
    }
    if (!zone) throw conflict("LOCATION_NOT_USABLE", "Aucune zone de réception active sur ce site : en créer une d'abord.");
    const batch = await createBatch(
      db,
      {
        siteId: s.siteId,
        kind: "RECEIVING",
        flow: "CONSIGNMENT",
        ownerKind: "PARTNER",
        ownerPartnerId: s.partnerId,
        receivingLocationId: zone,
        title: `Envoi ${s.reference}`,
        sourceDocType: "ENVOI_ANNONCE",
        sourceDocRef: s.reference,
        notes: [s.carrier, s.trackingNumber].filter(Boolean).join(" · ") || null,
      },
      ctx
    );
    batchId = batch.id;
    const lines = await db.$queryRaw<{ id: string; itemId: string | null; gtin: string | null; description: string | null; sizeLabel: string | null; qty: number }[]>(Prisma.sql`
      SELECT "id", "itemId", "gtin", "description", "sizeLabel", "qty" FROM "WarehouseInboundLine" WHERE "shipmentId" = ${s.id} ORDER BY "lineNo"`);
    await withTx(db, (tx) =>
      addBatchLinesTx(tx, batch.id, lines.map((l) => ({ itemId: l.itemId, gtin: l.gtin, description: l.description, sizeLabel: l.sizeLabel, expectedQty: l.qty, externalRef: l.id })))
    );
    await db.$executeRaw(Prisma.sql`UPDATE "WarehouseInboundShipment" SET "batchId" = ${batch.id}, "updatedAt" = now() WHERE "id" = ${s.id}`);
  } catch (err) {
    if (batchId) await setBatchStatus(db, { batchId, action: "CANCEL" }).catch(() => undefined);
    await db.$executeRaw(Prisma.sql`UPDATE "WarehouseInboundShipment" SET "status" = 'ANNOUNCED', "batchId" = NULL, "updatedAt" = now() WHERE "id" = ${s.id}`);
    throw err;
  }
  return (await listInboundShipments(db, { staff: true, id: s.id }))[0];
}
