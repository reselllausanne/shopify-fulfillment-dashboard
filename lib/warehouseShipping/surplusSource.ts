import { prisma } from "@/app/lib/prisma";
import { findUnitsByCode } from "@/lib/orderbook/book";
import { LEFT_STATES, OPEN_STATES, type UnitState } from "@/lib/orderbook/types";
import type { SurplusBookHit, SurplusSource } from "@/lib/warehouse/surplus";

/**
 * The order book's side of the surplus verdict (lib/warehouse/surplus.ts), plugged into the warehouse module like the
 * shipping source: every unit a code ever named, and the catalogue barcode of a StockX SKU + size.
 */

/** False only when the table does not exist (a database without the order book). A database that does not answer throws. */
async function hasBook(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ ok: string | null }[]>`SELECT to_regclass('"OrderBookUnit"')::text AS ok`;
  return Boolean(rows[0]?.ok);
}

const str = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

/** A SupplierVariant barcode for a StockX SKU and size, when the catalogue agrees on exactly one. */
async function gtinForSku(sku: string, size: string | null): Promise<string | null> {
  const sizes = size ? [...new Set([size, size.replace(",", "."), size.replace(".", ","), size.replace(/^EU\s*/i, "")])] : [];
  const rows = await prisma.supplierVariant.findMany({
    where: {
      supplierSku: { equals: sku, mode: "insensitive" },
      gtin: { not: null },
      ...(sizes.length ? { OR: [{ sizeNormalized: { in: sizes } }, { sizeRaw: { in: sizes } }] } : {}),
    },
    select: { gtin: true },
    take: 5,
  });
  const gtins = [...new Set(rows.map((r) => str(r.gtin)).filter((g): g is string => Boolean(g)))];
  return gtins.length === 1 ? gtins[0] : null;
}

/** The units of these lines whose pair is in an open Galaxus carton, on any station. */
async function inOpenCartons(lineRefs: string[]): Promise<Set<string>> {
  if (!lineRefs.length) return new Set();
  const rows = await prisma.packingCartonEntry
    .findMany({ where: { closedAt: null, lineRef: { in: [...new Set(lineRefs)] }, carton: { kind: "BOX" } }, select: { channel: true, lineRef: true, unitIndex: true } })
    .catch(() => []);
  return new Set(rows.map((r) => `${r.channel}:${r.lineRef}:${r.unitIndex}`));
}

export const surplusSource: SurplusSource = {
  async hitsFor(code) {
    if (!(await hasBook())) return [];
    const units = await findUnitsByCode(prisma, code);
    const packed = await inOpenCartons(units.map(({ unit }) => unit).filter((u) => OPEN_STATES.includes(u.state as UnitState)).map((u) => u.lineRef));
    return units.map(
      ({ unit: u }): SurplusBookHit => ({
        open: OPEN_STATES.includes(u.state as UnitState),
        packed: packed.has(`${u.channel}:${u.lineRef}:${u.unitIndex}`),
        left: LEFT_STATES.includes(u.state as UnitState) || u.state === "RETURNED",
        cancelled: u.state === "CANCELLED",
        orderRef: u.orderRef,
        gtin: u.gtin,
        sku: u.sku,
        productName: u.productName,
        sizeLabel: u.sizeLabel,
        supplierRef: u.supplierRef,
        tracking: u.tracking,
      })
    );
  },
  gtinForSku,
};
