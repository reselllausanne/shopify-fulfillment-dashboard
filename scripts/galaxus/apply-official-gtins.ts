/**
 * One-off (owner 2026-12-26): put Nike's official barcodes (galaxus/gtin/officialGtins.ts) on the catalogue
 * rows that already exist. Imports apply the same rule from now on; this fixes what they wrote before.
 *
 * - KickDB rows of a listed product or holding a listed code: barcode = officialGtin(urlKey, EU size).
 * - StockX supplier rows (stx_): same, EU size from the row's own size; providerKey rebuilt (STX_<gtin>).
 *   One row per barcode (digits): the row StockX synced last keeps it, then the one mapped to its own size.
 * - VariantMapping rows of those supplier rows follow.
 *
 * Dry run by default (prints every change). APPLY=1 writes in one transaction.
 *   npx tsx scripts/galaxus/apply-official-gtins.ts
 *   APPLY=1 npx tsx scripts/galaxus/apply-official-gtins.ts
 */
import { prisma } from "@/app/lib/prisma";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";
import { NO_GTIN_URLKEYS, OFFICIAL_GTIN_BY_URLKEY, officialGtin } from "@/galaxus/gtin/officialGtins";

const bare = (g: string | null | undefined) => String(g ?? "").replace(/\D/g, "").replace(/^0+/, "");
const forms = (g: string) => { const b = bare(g); return [b, b.padStart(12, "0"), b.padStart(13, "0"), b.padStart(14, "0")]; };

async function main() {
  const urlKeys = [...Object.keys(OFFICIAL_GTIN_BY_URLKEY), ...NO_GTIN_URLKEYS];
  const codes = Object.values(OFFICIAL_GTIN_BY_URLKEY).flatMap((t) => Object.values(t));
  const allForms = [...new Set(codes.flatMap(forms))];

  const kv = await prisma.kickDBVariant.findMany({
    where: { OR: [{ product: { urlKey: { in: urlKeys } } }, { gtin: { in: allForms } }] },
    select: { id: true, sizeEu: true, gtin: true, product: { select: { urlKey: true } } },
  });
  const kvChanges = kv
    .map((r) => ({ id: r.id, urlKey: r.product?.urlKey ?? null, sizeEu: r.sizeEu, from: r.gtin, to: officialGtin({ urlKey: r.product?.urlKey, sizeEu: r.sizeEu, gtin: r.gtin }) }))
    .filter((c) => (c.from ?? null) !== (c.to ?? null));

  const maps = await prisma.variantMapping.findMany({
    where: { kickdbVariant: { product: { urlKey: { in: urlKeys } } }, supplierVariantId: { startsWith: "stx_" } },
    select: { supplierVariantId: true, kickdbVariant: { select: { sizeEu: true, product: { select: { urlKey: true } } } } },
  });
  const mapBySv = new Map(maps.map((m) => [m.supplierVariantId!, m.kickdbVariant]));
  const sv = await prisma.supplierVariant.findMany({
    where: { supplierVariantId: { startsWith: "stx_" }, OR: [{ supplierVariantId: { in: [...mapBySv.keys()] } }, { gtin: { in: allForms } }] },
    select: { supplierVariantId: true, gtin: true, providerKey: true, sizeRaw: true, lastSyncAt: true, updatedAt: true, manualLock: true },
  });
  const mappedOf = async (id: string) => mapBySv.get(id) ?? (await prisma.variantMapping.findFirst({ where: { supplierVariantId: id }, select: { kickdbVariant: { select: { sizeEu: true, product: { select: { urlKey: true } } } } } }))?.kickdbVariant ?? null;
  const planned: Array<{ id: string; urlKey: string | null; size: string | null; from: string | null; to: string | null; sameSize: boolean; fresh: number; lock: boolean }> = [];
  for (const r of sv) {
    const k = await mappedOf(r.supplierVariantId);
    const urlKey = k?.product?.urlKey ?? null;
    const size = r.sizeRaw ?? k?.sizeEu ?? null;
    const to = officialGtin({ urlKey, sizeEu: size, gtin: r.gtin });
    const sameSize = String(k?.sizeEu ?? "").replace(/^EU\s*/i, "") === String(r.sizeRaw ?? "").replace(/^EU\s*/i, "");
    planned.push({ id: r.supplierVariantId, urlKey, size, from: r.gtin, to, sameSize, fresh: r.lastSyncAt?.getTime() ?? 0, lock: r.manualLock });
  }
  // One row per barcode.
  const byCode = new Map<string, typeof planned>();
  for (const p of planned) if (p.to) { const b = bare(p.to); byCode.set(b, [...(byCode.get(b) ?? []), p]); }
  for (const rows of byCode.values()) {
    if (rows.length < 2) continue;
    // The row StockX still syncs (live price and asks) first: a stale copy must not hold the code.
    rows.sort((a, b) => b.fresh - a.fresh || Number(b.sameSize) - Number(a.sameSize) || Number(Boolean(b.from && bare(b.from) === bare(b.to))) - Number(Boolean(a.from && bare(a.from) === bare(a.to))));
    for (const r of rows.slice(1)) r.to = null;
  }
  const svChanges = planned.filter((p) => (p.from ?? null) !== (p.to ?? null));

  console.log(`KickDB rows: ${kvChanges.length} to change`);
  for (const c of kvChanges) console.log(`  kv ${c.urlKey} EU ${c.sizeEu}: ${c.from ?? "∅"} → ${c.to ?? "∅"}`);
  console.log(`StockX supplier rows: ${svChanges.length} to change`);
  for (const c of svChanges) console.log(`  ${c.id} ${c.urlKey ?? "(unmapped)"} ${c.size}: ${c.from ?? "∅"} → ${c.to ?? "∅"}${c.lock ? " [manual lock]" : ""}`);
  if (process.env.APPLY !== "1") return console.log("dry run: nothing written (APPLY=1 to write)");

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    // Clear first so a barcode moving between rows never meets the (providerKey, gtin) unique key twice.
    for (const c of svChanges) await tx.supplierVariant.update({ where: { supplierVariantId: c.id }, data: { gtin: null, providerKey: null, updatedAt: now } });
    for (const c of svChanges) {
      if (!c.to) continue;
      const providerKey = buildProviderKey(c.to, c.id);
      await tx.supplierVariant.update({ where: { supplierVariantId: c.id }, data: { gtin: c.to, providerKey, updatedAt: now } });
    }
    for (const c of svChanges) {
      await tx.variantMapping.updateMany({ where: { supplierVariantId: c.id }, data: { gtin: c.to, providerKey: c.to ? buildProviderKey(c.to, c.id) : null } });
    }
    for (const c of kvChanges) await tx.kickDBVariant.update({ where: { id: c.id }, data: { gtin: c.to } });
  }, { timeout: 120_000 });
  console.log("written");
}

main().then(() => process.exit(0), (e) => { console.error("FAILED", e?.message ?? e); process.exit(1); });
