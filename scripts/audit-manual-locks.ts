/**
 * Read-only audit of every `manualLock = true` STX SupplierVariant (audit 2026-12-07 §4.2):
 * which note family wrote the lock, the manual stock it publishes, how many pairs the physical
 * mirror still holds for that GTIN, and how old the frozen STX data is.
 *
 * The periodic sweep (`staleLiquidationLocks.ts`) only releases `restock:liquidation` and
 * `phase4:liquidation`; every other family is a residue once the pair left the shelf, and
 * Galaxus keeps publishing it. This script writes nothing: it prints a summary and a CSV so
 * the owner can decide what to release.
 *
 *   docker compose exec -T web npx tsx scripts/audit-manual-locks.ts [--csv=.data/manual-locks-audit.csv]
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { prisma } from "@/app/lib/prisma";

type Row = {
  supplierVariantId: string;
  supplierProductName: string | null;
  sizeRaw: string | null;
  manualNote: string | null;
  manualStock: number | null;
  manualPrice: string | null;
  price: string | null;
  stock: number | null;
  lastSyncAt: Date | null;
  updatedAt: Date | null;
  gtin: string | null;
  mappingGtin: string | null;
  physicalQty: number;
  physicalLocations: string | null;
  onlineQty: number;
};

function arg(name: string): string | undefined {
  return process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

/** Note family = first token, lower-cased, with trailing ids stripped (`restock:liquidation 2026-…` → `restock:liquidation`). */
export function noteFamily(note: string | null | undefined): string {
  const first = String(note ?? "").trim().split(/\s+/)[0] ?? "";
  return (first || "(empty)").toLowerCase().slice(0, 40);
}

export function classify(r: { manualStock: number | null; physicalQty: number; manualNote: string | null }): "shelf" | "sold_out_locked" | "zero_locked" | "no_stock_claim" {
  const claims = (r.manualStock ?? 0) > 0;
  if (r.physicalQty > 0) return "shelf"; // pair still on a shelf: lock is doing its job
  if (claims) return "sold_out_locked"; // publishes stock the mirror no longer has → residue
  if (r.manualStock === 0) return "zero_locked"; // frozen at 0 (soldCheckCron leftover)
  return "no_stock_claim";
}

async function main() {
  const rows = await prisma.$queryRawUnsafe<Row[]>(`
    SELECT
      sv."supplierVariantId",
      sv."supplierProductName",
      sv."sizeRaw",
      sv."manualNote",
      sv."manualStock",
      sv."manualPrice"::text AS "manualPrice",
      sv."price"::text AS "price",
      sv."stock",
      sv."lastSyncAt",
      sv."updatedAt",
      sv."gtin",
      vm."gtin" AS "mappingGtin",
      COALESCE((
        SELECT SUM(s."available")::int FROM "public"."ShopifyVariantLocationStock" s
        WHERE s."sourceType" = 'physical' AND s."available" > 0
          AND NULLIF(LTRIM(s."gtin", '0'), '') IN (NULLIF(LTRIM(sv."gtin", '0'), ''), NULLIF(LTRIM(vm."gtin", '0'), ''))
      ), 0) AS "physicalQty",
      (
        SELECT string_agg(DISTINCT s."locationName", '|') FROM "public"."ShopifyVariantLocationStock" s
        WHERE s."sourceType" = 'physical' AND s."available" > 0
          AND NULLIF(LTRIM(s."gtin", '0'), '') IN (NULLIF(LTRIM(sv."gtin", '0'), ''), NULLIF(LTRIM(vm."gtin", '0'), ''))
      ) AS "physicalLocations",
      COALESCE((
        SELECT SUM(s."available")::int FROM "public"."ShopifyVariantLocationStock" s
        WHERE s."sourceType" = 'online' AND s."available" > 0
          AND NULLIF(LTRIM(s."gtin", '0'), '') IN (NULLIF(LTRIM(sv."gtin", '0'), ''), NULLIF(LTRIM(vm."gtin", '0'), ''))
      ), 0) AS "onlineQty"
    FROM "public"."SupplierVariant" sv
    LEFT JOIN "public"."VariantMapping" vm ON vm."supplierVariantId" = sv."supplierVariantId"
    WHERE sv."manualLock" = true
      AND sv."supplierVariantId" LIKE 'stx\\_%' ESCAPE '\\'
    ORDER BY sv."manualNote", sv."supplierProductName", sv."sizeRaw"`);

  const mirror = await prisma.$queryRawUnsafe<Array<{ n: number; locations: number; newest: Date | null }>>(`
    SELECT COUNT(*)::int AS n, COUNT(DISTINCT "locationId")::int AS locations, MAX("lastSeenAt") AS newest
    FROM "public"."ShopifyVariantLocationStock" WHERE "sourceType" = 'physical' AND "available" > 0`);

  const now = Date.now();
  const byFamily = new Map<string, { total: number; shelf: number; sold_out_locked: number; zero_locked: number; no_stock_claim: number; manualStockSum: number; staleSync48h: number }>();
  const csv: string[] = ["family,class,supplierVariantId,name,size,gtin,manualNote,manualStock,manualPrice,stxPrice,stxStock,physicalQty,physicalLocations,onlineQty,lastSyncAgeH,updatedAgeH"];
  for (const r of rows) {
    const fam = noteFamily(r.manualNote);
    const cls = classify(r);
    const f = byFamily.get(fam) ?? { total: 0, shelf: 0, sold_out_locked: 0, zero_locked: 0, no_stock_claim: 0, manualStockSum: 0, staleSync48h: 0 };
    f.total += 1;
    f[cls] += 1;
    f.manualStockSum += Math.max(0, r.manualStock ?? 0);
    const syncAgeH = r.lastSyncAt ? (now - new Date(r.lastSyncAt).getTime()) / 3_600_000 : Infinity;
    if (syncAgeH > 48) f.staleSync48h += 1;
    byFamily.set(fam, f);
    const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    csv.push(
      [
        fam,
        cls,
        r.supplierVariantId,
        q(r.supplierProductName),
        q(r.sizeRaw),
        r.gtin ?? r.mappingGtin ?? "",
        q(r.manualNote),
        r.manualStock ?? "",
        r.manualPrice ?? "",
        r.price ?? "",
        r.stock ?? "",
        r.physicalQty,
        q(r.physicalLocations),
        r.onlineQty,
        Number.isFinite(syncAgeH) ? Math.round(syncAgeH) : "",
        r.updatedAt ? Math.round((now - new Date(r.updatedAt).getTime()) / 3_600_000) : "",
      ].join(",")
    );
  }

  const summary = {
    at: new Date().toISOString(),
    locked: rows.length,
    physicalMirror: { rows: mirror[0]?.n ?? 0, locations: mirror[0]?.locations ?? 0, newest: mirror[0]?.newest ?? null },
    classes: {
      shelf: rows.filter((r) => classify(r) === "shelf").length,
      sold_out_locked: rows.filter((r) => classify(r) === "sold_out_locked").length,
      zero_locked: rows.filter((r) => classify(r) === "zero_locked").length,
      no_stock_claim: rows.filter((r) => classify(r) === "no_stock_claim").length,
    },
    byFamily: Object.fromEntries([...byFamily.entries()].sort((a, b) => b[1].total - a[1].total)),
  };
  console.log(JSON.stringify(summary, null, 2));

  const out = arg("csv") ?? ".data/manual-locks-audit.csv";
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${csv.join("\n")}\n`, "utf8");
  console.log(`csv: ${out} (${rows.length} rows)`);
}

if (process.argv[1] && /audit-manual-locks/.test(process.argv[1])) {
  main()
    .catch((err) => {
      console.error("[manual-locks-audit] fatal", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
