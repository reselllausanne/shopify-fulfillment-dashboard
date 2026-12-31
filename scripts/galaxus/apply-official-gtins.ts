/**
 * One-off (owner 2026-12-26): put Nike's official barcodes (galaxus/gtin/officialGtins.ts) on the catalogue
 * rows that already exist. Imports apply the same rule from now on; this fixes what they wrote before.
 *
 * - KickDB rows of a listed product or holding a listed code: barcode = officialGtin(urlKey, EU size).
 * - StockX supplier rows (stx_<StockX size id>): same, for the size StockX gives that id. The size written on the row
 *   is not trusted: while two sizes shared a code, the live sync wrote one size's data on the other size's row
 *   (2026-12-27: the row of StockX's EU 41 said EU 42). One row per barcode (digits), providerKey rebuilt (STX_<gtin>).
 * - VariantMapping rows of those supplier rows follow, linked back to their own size.
 * After writing, run the stored StockX data of the listed products through the live import again (REINGEST=1 does
 * only that): it puts price, stock and size of each row right.
 *
 * Dry run by default (prints every change). APPLY=1 writes in one transaction.
 *   npx tsx scripts/galaxus/apply-official-gtins.ts
 *   APPLY=1 npx tsx scripts/galaxus/apply-official-gtins.ts
 */
import { prisma } from "@/app/lib/prisma";
import { buildProviderKey } from "@/galaxus/supplier/providerKey";
import { reingestStoredStxProduct } from "@/galaxus/kickdb/reingestStored";
import { NO_GTIN_URLKEYS, OFFICIAL_GTIN_BY_URLKEY, officialGtin } from "@/galaxus/gtin/officialGtins";

const bare = (g: string | null | undefined) => String(g ?? "").replace(/\D/g, "").replace(/^0+/, "");
const forms = (g: string) => { const b = bare(g); return [b, b.padStart(12, "0"), b.padStart(13, "0"), b.padStart(14, "0")]; };

async function main() {
  const urlKeys = [...Object.keys(OFFICIAL_GTIN_BY_URLKEY), ...NO_GTIN_URLKEYS];
  const codes = Object.values(OFFICIAL_GTIN_BY_URLKEY).flatMap((t) => Object.values(t));
  const allForms = [...new Set(codes.flatMap(forms))];

  const kv = await prisma.kickDBVariant.findMany({
    where: { OR: [{ product: { urlKey: { in: urlKeys } } }, { gtin: { in: allForms } }] },
    select: { id: true, sizeEu: true, gtin: true, ean: true, product: { select: { urlKey: true } } },
  });
  // The second code of a size is searched by the scanners too: a listed code may only sit on its own size.
  const listed = new Set(codes.map(bare));
  const eanClears = kv.filter((r) => r.ean && listed.has(bare(r.ean))).map((r) => r.id);
  const kvChanges = kv
    .map((r) => ({ id: r.id, urlKey: r.product?.urlKey ?? null, sizeEu: r.sizeEu, from: r.gtin, to: officialGtin({ urlKey: r.product?.urlKey, sizeEu: r.sizeEu, gtin: r.gtin }) }))
    .filter((c) => (c.from ?? null) !== (c.to ?? null));

  const maps = await prisma.variantMapping.findMany({
    where: { kickdbVariant: { product: { urlKey: { in: urlKeys } } }, supplierVariantId: { startsWith: "stx_" } },
    select: { supplierVariantId: true, kickdbVariant: { select: { sizeEu: true, product: { select: { urlKey: true } } } } },
  });
  const mapBySv = new Map(maps.map((m) => [m.supplierVariantId!, m.kickdbVariant]));
  const own = await prisma.kickDBVariant.findMany({
    where: { product: { urlKey: { in: urlKeys } } },
    select: { id: true, kickdbVariantId: true, sizeEu: true, product: { select: { urlKey: true } } },
  });
  const sv = await prisma.supplierVariant.findMany({
    where: { supplierVariantId: { startsWith: "stx_" }, OR: [{ supplierVariantId: { in: [...mapBySv.keys(), ...own.map((v) => `stx_${v.kickdbVariantId}`)] } }, { gtin: { in: allForms } }] },
    select: { supplierVariantId: true, gtin: true, providerKey: true, sizeRaw: true, lastSyncAt: true, updatedAt: true, manualLock: true },
  });
  const others = sv.map((r) => r.supplierVariantId.slice(4)).filter((id) => !own.some((v) => v.kickdbVariantId === id));
  own.push(...(await prisma.kickDBVariant.findMany({ where: { kickdbVariantId: { in: others } }, select: { id: true, kickdbVariantId: true, sizeEu: true, product: { select: { urlKey: true } } } })));
  const ownBySv = new Map(own.map((v) => [`stx_${v.kickdbVariantId}`, v]));
  const mappedOf = async (id: string) => mapBySv.get(id) ?? (await prisma.variantMapping.findFirst({ where: { supplierVariantId: id }, select: { kickdbVariant: { select: { sizeEu: true, product: { select: { urlKey: true } } } } } }))?.kickdbVariant ?? null;
  const planned: Array<{ id: string; urlKey: string | null; size: string | null; from: string | null; to: string | null; sameSize: boolean; fresh: number; lock: boolean }> = [];
  for (const r of sv) {
    const mine = ownBySv.get(r.supplierVariantId);
    const k = mine ?? (await mappedOf(r.supplierVariantId));
    const urlKey = k?.product?.urlKey ?? null;
    const size = mine?.sizeEu ?? r.sizeRaw ?? k?.sizeEu ?? null;
    const to = officialGtin({ urlKey, sizeEu: size, gtin: r.gtin });
    const sameSize = Boolean(mine) && Boolean(OFFICIAL_GTIN_BY_URLKEY[urlKey ?? ""]) || String(k?.sizeEu ?? "").replace(/^EU\s*/i, "") === String(r.sizeRaw ?? "").replace(/^EU\s*/i, "");
    planned.push({ id: r.supplierVariantId, urlKey, size, from: r.gtin, to, sameSize, fresh: r.lastSyncAt?.getTime() ?? 0, lock: r.manualLock });
  }
  const ownRow = (p: { id: string; urlKey: string | null }) => ownBySv.has(p.id) && Boolean(OFFICIAL_GTIN_BY_URLKEY[p.urlKey ?? ""]);
  // One row per barcode.
  const byCode = new Map<string, typeof planned>();
  for (const p of planned) if (p.to) { const b = bare(p.to); byCode.set(b, [...(byCode.get(b) ?? []), p]); }
  for (const rows of byCode.values()) {
    if (rows.length < 2) continue;
    // StockX's own row for that size of the listed product first, then the row it synced last.
    rows.sort((a, b) => Number(ownRow(b)) - Number(ownRow(a)) || b.fresh - a.fresh || Number(b.sameSize) - Number(a.sameSize) || Number(Boolean(b.from && bare(b.from) === bare(b.to))) - Number(Boolean(a.from && bare(a.from) === bare(a.to))));
    for (const r of rows.slice(1)) r.to = null;
  }
  const svChanges = planned.filter((p) => (p.from ?? null) !== (p.to ?? null));

  console.log(`KickDB rows: ${kvChanges.length} to change`);
  for (const c of kvChanges) console.log(`  kv ${c.urlKey} EU ${c.sizeEu}: ${c.from ?? "∅"} → ${c.to ?? "∅"}`);
  console.log(`KickDB second codes to clear: ${eanClears.length}`);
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
    // Every row of the listed products points back to its own size, changed code or not.
    for (const r of sv) {
      const mine = ownBySv.get(r.supplierVariantId);
      if (mine) await tx.variantMapping.updateMany({ where: { supplierVariantId: r.supplierVariantId, OR: [{ kickdbVariantId: null }, { kickdbVariantId: { not: mine.id } }] }, data: { kickdbVariantId: mine.id } });
    }
    if (eanClears.length) await tx.kickDBVariant.updateMany({ where: { id: { in: eanClears } }, data: { ean: null } });
    for (const c of kvChanges) await tx.kickDBVariant.update({ where: { id: c.id }, data: { gtin: c.to } });
  }, { timeout: 120_000 });
  console.log("written");
  await reingest(urlKeys);
}

async function reingest(urlKeys: string[]) {
  const products = await prisma.kickDBProduct.findMany({ where: { urlKey: { in: urlKeys } }, select: { kickdbProductId: true, urlKey: true } });
  for (const p of products) console.log("re-import", p.urlKey, JSON.stringify(await reingestStoredStxProduct(p.kickdbProductId)));
}

const job = process.env.REINGEST === "1" ? reingest([...Object.keys(OFFICIAL_GTIN_BY_URLKEY), ...NO_GTIN_URLKEYS]) : main();
job.then(() => process.exit(0), (e) => { console.error("FAILED", e?.message ?? e); process.exit(1); });
