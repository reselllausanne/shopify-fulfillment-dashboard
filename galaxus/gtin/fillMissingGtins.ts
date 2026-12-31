import { prisma } from "@/app/lib/prisma";
import { validateGtin } from "@/app/lib/normalize";
import { PROVEN_GTIN_BY_SIZE, PROVEN_SIZE_BY_GTIN } from "@/galaxus/gtin/officialGtins";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";
import { lookupBarcodesByStyle, normalizeEuSize, type BarcodesGgStyleAnswer } from "@/lib/barcodesGg";

/**
 * A size of a StockX product often has its barcode in one table and not in the other (pckt gives a GTIN for
 * 4 sizes of 21, an older scan or import gave one to another size). Each time a product is ingested we compare
 * what we hold and add what is missing, never overwrite:
 *
 *   1. KickDBVariant (the catalogue table, name kept from KickDB) <-> SupplierVariant (the StockX offer):
 *      a barcode known on one side is copied to the other. Free, one SELECT per product.
 *   2. Sizes still without any barcode that are in stock: Barcodes.gg answers the whole size run of the
 *      style in one call; only verified barcodes of the same EU size are taken.
 *
 * A style Barcodes.gg does not know marks the size NOT_FOUND on its VariantMapping (retried after 60 days).
 */

export type GtinFillRow = {
  kvId: string;
  sizeEu: string | null;
  kvGtin: string | null;
  kvEan: string | null;
  svId: string | null;
  svGtin: string | null;
  svStock: number | null;
  mappingStatus: string | null;
  mappingUpdatedAt: Date | null;
};

export type GtinFillAction =
  | { kind: "kv"; kvId: string; gtin: string }
  | { kind: "sv"; svId: string; kvId: string; gtin: string; source: "local" | "barcodes.gg" };

/** A size Barcodes.gg did not know is not asked again for two months: no loop over products that never get a barcode. */
export const NOT_FOUND_RETRY_MS = 60 * 24 * 60 * 60 * 1000;

/** GTIN-8/12/13/14 with a correct check digit (a typo or a size-run guess rarely survives it). */
export function isGoodGtin(value: string | null | undefined): boolean {
  const g = String(value ?? "").trim();
  if (!validateGtin(g)) return false;
  const digits = g.split("").map(Number);
  const check = digits.pop() as number;
  let sum = 0;
  digits.reverse().forEach((d, i) => {
    sum += d * (i % 2 === 0 ? 3 : 1);
  });
  return (10 - (sum % 10)) % 10 === check;
}

const pickKvGtin = (r: GtinFillRow): string | null =>
  [r.kvGtin, r.kvEan].map((v) => String(v ?? "").trim()).find((v) => isGoodGtin(v)) ?? null;

/** Rows whose size has no barcode on either side, in stock, and not recently looked up in vain. */
export function rowsNeedingLookup(rows: GtinFillRow[], now = Date.now()): GtinFillRow[] {
  return rows.filter((r) => {
    if (!r.svId || (r.svStock ?? 0) <= 0) return false;
    if (String(r.svGtin ?? "").trim() || pickKvGtin(r)) return false;
    if (!r.sizeEu) return false;
    if (r.mappingStatus === "NOT_FOUND" && r.mappingUpdatedAt && now - r.mappingUpdatedAt.getTime() < NOT_FOUND_RETRY_MS) return false;
    return true;
  });
}

/** What to write, from what we already hold (step 1) and, when given, the size run of the style (step 2). */
export function planGtinFill(
  rows: GtinFillRow[],
  styleSizes: Array<{ eu: string; gtin: string; verified: boolean }> | null
): GtinFillAction[] {
  const actions: GtinFillAction[] = [];
  const taken = new Set<string>();
  for (const r of rows) {
    for (const g of [r.svGtin, r.kvGtin, r.kvEan]) if (isGoodGtin(g)) taken.add(String(g).trim());
  }
  const bySize = new Map<string, string[]>();
  for (const s of styleSizes ?? []) {
    if (!s.verified || !isGoodGtin(s.gtin)) continue;
    const list = bySize.get(s.eu) ?? [];
    list.push(s.gtin.trim());
    bySize.set(s.eu, list);
  }
  const wanted = new Set(rowsNeedingLookup(rows).map((r) => r.kvId));
  for (const r of rows) {
    const sv = isGoodGtin(r.svGtin) ? String(r.svGtin).trim() : null;
    const kv = pickKvGtin(r);
    if (sv && !kv) {
      actions.push({ kind: "kv", kvId: r.kvId, gtin: sv });
    } else if (!sv && kv && r.svId) {
      actions.push({ kind: "sv", svId: r.svId, kvId: r.kvId, gtin: kv, source: "local" });
    } else if (!sv && !kv && r.svId && wanted.has(r.kvId) && r.sizeEu) {
      // Exactly one candidate for this size, and a barcode already used by another size is never reused.
      const candidates = bySize.get(normalizeEuSize(r.sizeEu)) ?? [];
      const unique = Array.from(new Set(candidates));
      if (unique.length === 1 && !taken.has(unique[0])) {
        taken.add(unique[0]);
        actions.push({ kind: "sv", svId: r.svId, kvId: r.kvId, gtin: unique[0], source: "barcodes.gg" });
        actions.push({ kind: "kv", kvId: r.kvId, gtin: unique[0] });
      }
    }
  }
  return actions;
}

/** Calls to Barcodes.gg are billed per hit: a daily ceiling and a pause after a refusal. */
const budget = { day: "", used: 0, pausedUntil: 0 };
export function barcodesGgBudgetLeft(max: number, now = new Date()): number {
  const day = now.toISOString().slice(0, 10);
  if (budget.day !== day) {
    budget.day = day;
    budget.used = 0;
  }
  if (now.getTime() < budget.pausedUntil) return 0;
  return Math.max(0, max - budget.used);
}
/**
 * Barcodes.gg allows about 60 calls a minute: calls of this process leave at least this long between them
 * (GTIN_FILL_MIN_INTERVAL_MS, default 1100 ms). Products that need no call are never delayed.
 */
let gate: Promise<void> = Promise.resolve();
function waitForBarcodesGgSlot(): Promise<void> {
  const minMs = Math.max(0, Number(process.env.GTIN_FILL_MIN_INTERVAL_MS ?? 1100));
  const mine = gate.then(() => new Promise<void>((resolve) => setTimeout(resolve, minMs)));
  gate = mine;
  return mine;
}

export function resetBarcodesGgBudgetForTests(): void {
  budget.day = "";
  budget.used = 0;
  budget.pausedUntil = 0;
}

export type GtinFillIo = {
  loadRows: (productRowId: string) => Promise<GtinFillRow[]>;
  apply: (actions: GtinFillAction[]) => Promise<{ kv: number; sv: number }>;
  markNotFound: (svIds: string[]) => Promise<void>;
};

export const defaultGtinFillIo: GtinFillIo = {
  async loadRows(productRowId) {
    return prisma.$queryRaw<GtinFillRow[]>`
      SELECT kv."id" AS "kvId", kv."sizeEu", kv."gtin" AS "kvGtin", kv."ean" AS "kvEan",
             sv."supplierVariantId" AS "svId", sv."gtin" AS "svGtin", sv."stock" AS "svStock",
             m."status" AS "mappingStatus", m."updatedAt" AS "mappingUpdatedAt"
      FROM "KickDBVariant" kv
      LEFT JOIN "VariantMapping" m ON m."kickdbVariantId" = kv."id" AND m."supplierVariantId" LIKE 'stx\_%'
      LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = m."supplierVariantId"
      WHERE kv."productId" = ${productRowId}
    `;
  },
  async apply(actions) {
    let kv = 0;
    let sv = 0;
    const now = new Date();
    for (const a of actions) {
      if (a.kind === "kv") {
        const res = await prisma.kickDBVariant.updateMany({ where: { id: a.kvId, gtin: null, ean: null }, data: { gtin: a.gtin } });
        kv += res.count;
        continue;
      }
      // Never give one barcode to two offers: the first holder keeps it.
      const holder = await prisma.supplierVariant.findFirst({ where: { gtin: a.gtin, NOT: { supplierVariantId: a.svId } }, select: { supplierVariantId: true } });
      if (holder) continue;
      const providerKey = buildProviderKey(a.gtin, a.svId);
      if (!providerKey) continue;
      const res = await prisma.supplierVariant.updateMany({ where: { supplierVariantId: a.svId, gtin: null }, data: { gtin: a.gtin, providerKey, updatedAt: now } });
      if (res.count === 0) continue;
      sv += res.count;
      await prisma.variantMapping.updateMany({
        where: { supplierVariantId: a.svId },
        data: { gtin: a.gtin, providerKey, status: "SUPPLIER_GTIN" },
      });
    }
    return { kv, sv };
  },
  async markNotFound(svIds) {
    if (svIds.length === 0) return;
    await prisma.variantMapping.updateMany({
      where: { supplierVariantId: { in: svIds }, gtin: null, status: { in: ["PENDING_GTIN", "NOT_FOUND"] } },
      data: { status: "NOT_FOUND" },
    });
  },
};

export type GtinFillResult = {
  kvFilled: number;
  svFilled: number;
  fromBarcodesGg: number;
  lookedUp: boolean;
  notFound: number;
};

export async function fillMissingGtinsForProduct(
  productRowId: string,
  styleCode: string | null,
  options: {
    io?: GtinFillIo;
    lookup?: (style: string) => Promise<BarcodesGgStyleAnswer>;
    /** Calls to Barcodes.gg allowed per day for this process (0 = local step only). */
    dailyMax?: number;
  } = {}
): Promise<GtinFillResult> {
  const io = options.io ?? defaultGtinFillIo;
  const dailyMax = options.dailyMax ?? Number(process.env.GTIN_FILL_DAILY_MAX ?? 300);
  const out: GtinFillResult = { kvFilled: 0, svFilled: 0, fromBarcodesGg: 0, lookedUp: false, notFound: 0 };
  const rows = await io.loadRows(productRowId);
  if (rows.length === 0) return out;
  // Models whose StockX codes sit on the wrong sizes: Barcodes.gg copies StockX, it would bring the error back.
  if (rows.some((r) => r.svId && PROVEN_GTIN_BY_SIZE.has(r.svId.replace(/^stx_/, "")))) return out;

  let styleSizes: Array<{ eu: string; gtin: string; verified: boolean }> | null = null;
  const needing = rowsNeedingLookup(rows);
  const style = String(styleCode ?? "").trim();
  if (needing.length > 0 && style && dailyMax > 0 && barcodesGgBudgetLeft(dailyMax) > 0) {
    budget.used += 1;
    await waitForBarcodesGgSlot();
    const answer = await (options.lookup ?? lookupBarcodesByStyle)(style);
    out.lookedUp = true;
    if (answer.ok) {
      styleSizes = answer.sizes.filter((x) => !PROVEN_SIZE_BY_GTIN.has(x.gtin.replace(/\D/g, "").replace(/^0+/, "")));
    } else if (answer.reason === "quota") {
      budget.pausedUntil = Date.now() + 30 * 60_000;
    } else if (answer.reason === "not_found") {
      await io.markNotFound(needing.map((r) => r.svId as string));
      out.notFound = needing.length;
    }
  }

  const actions = planGtinFill(rows, styleSizes);
  if (actions.length > 0) {
    const done = await io.apply(actions);
    out.kvFilled = done.kv;
    out.svFilled = done.sv;
    out.fromBarcodesGg = actions.filter((a) => a.kind === "sv" && a.source === "barcodes.gg").length;
  }
  if (styleSizes) {
    // Sizes the style answer did not cover stay NOT_FOUND for two months instead of costing a call each time.
    const covered = new Set(actions.filter((a) => a.kind === "sv").map((a) => (a as { svId: string }).svId));
    const missed = needing.map((r) => r.svId as string).filter((id) => !covered.has(id));
    if (missed.length > 0) {
      await io.markNotFound(missed);
      out.notFound += missed.length;
    }
  }
  return out;
}
