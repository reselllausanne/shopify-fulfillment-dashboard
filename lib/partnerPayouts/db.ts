import { Prisma } from "@prisma/client";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "@/lib/warehouse/db";

/**
 * Database plumbing of the payouts module. Raw SQL only (like the warehouse module): no generated model is needed,
 * every statement is written out, indexed and bounded. Money columns are bigint rappen.
 */

export type PayoutDb = WarehouseDb;
export type PayoutConn = WarehouseConn;
export type PayoutTx = WarehouseTx;
export { withTx };

/** A JS instant as the naive UTC timestamp the `timestamp(3)` columns hold (independent of the session time zone). */
export const ts = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/** Serialises everything that moves one depositor's money (settlement, payout build, approval). Released at commit. */
export async function lockPartnerTx(tx: PayoutTx, partnerId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`partner-payout:${partnerId}`}))`);
}

/** Entry kinds that earn or cost money on sales (swept into payouts). */
export const EARNING_SQL = Prisma.sql`('SALE', 'COMMISSION', 'FEE', 'RETURN_REVERSAL', 'ADJUSTMENT')`;

export const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
