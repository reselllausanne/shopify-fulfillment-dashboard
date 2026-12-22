#!/usr/bin/env npx tsx
/**
 * One pass over the Shopify-listed StockX catalogue: add the barcodes we are missing (never overwrite).
 *   1. a barcode known on the offer (SupplierVariant) or on the catalogue size (KickDBVariant) but not the other
 *      is copied across: free;
 *   2. in-stock sizes with no barcode anywhere: Barcodes.gg, one call per style (size run), verified barcodes only.
 * The same step runs on every full product fetch (galaxus/kickdb/upsertProduct.ts); this script catches up the
 * products that are not fetched again soon.
 *
 * Dry run by default (no write, no Barcodes.gg call): it counts what a real run would do.
 *   npx tsx scripts/enrich-missing-gtins.ts --limit=2000
 *   npx tsx scripts/enrich-missing-gtins.ts --apply --limit=500 --daily-max=300
 *   npx tsx scripts/enrich-missing-gtins.ts --apply --local-only     # copy across, no Barcodes.gg call
 * Options: --limit=N products (default 500) · --after=<product row id> to resume · --concurrency=N (default 3)
 *          --daily-max=N Barcodes.gg calls this run (default 300) · --pause-ms=N between products (default 150)
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import {
  defaultGtinFillIo,
  fillMissingGtinsForProduct,
  planGtinFill,
  rowsNeedingLookup,
  type GtinFillIo,
} from "@/galaxus/gtin/fillMissingGtins";

function arg(name: string, fallback: string): string {
  return process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
}
const APPLY = process.argv.includes("--apply");
const LOCAL_ONLY = process.argv.includes("--local-only");
const LIMIT = Math.max(1, Number(arg("limit", "500")));
const CONCURRENCY = Math.max(1, Math.min(8, Number(arg("concurrency", "3"))));
const DAILY_MAX = LOCAL_ONLY ? 0 : Math.max(0, Number(arg("daily-max", "300")));
const PAUSE_MS = Math.max(0, Number(arg("pause-ms", "150")));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Candidate = { id: string; styleId: string | null };

async function nextCandidates(after: string, take: number): Promise<Candidate[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '110s'`);
    return tx.$queryRaw<Candidate[]>`
      SELECT p."id", p."styleId"
      FROM "KickDBProduct" p
      JOIN "ShopifySyncState" sss ON sss."kickdbProductId" = p."kickdbProductId" AND sss."syncStatus" = 'synced'
      WHERE p."id" > ${after}
        AND EXISTS (
          SELECT 1 FROM "KickDBVariant" kv
          JOIN "VariantMapping" m ON m."kickdbVariantId" = kv."id"
          JOIN "SupplierVariant" sv ON sv."supplierVariantId" = m."supplierVariantId"
          WHERE kv."productId" = p."id" AND sv."stock" > 0 AND sv."supplierVariantId" LIKE 'stx\_%'
            AND ((kv."gtin" IS NULL AND kv."ean" IS NULL) OR sv."gtin" IS NULL)
        )
      ORDER BY p."id"
      LIMIT ${take}
    `;
  }, { timeout: 130_000, maxWait: 30_000 });
}

async function main() {
  console.log(`${APPLY ? "APPLY" : "DRY-RUN"}${LOCAL_ONLY ? " (local copy only)" : ""} | limit=${LIMIT} products | concurrency=${CONCURRENCY} | Barcodes.gg calls max ${DAILY_MAX}`);
  let after = arg("after", "");
  let seen = 0;
  const tot = { products: 0, kvFilled: 0, svFilled: 0, fromBarcodesGg: 0, lookups: 0, notFound: 0, wouldCopy: 0, wouldLookup: 0 };
  let calls = 0;
  const dryIo: GtinFillIo = {
    loadRows: defaultGtinFillIo.loadRows,
    apply: async (actions) => ({ kv: actions.filter((a) => a.kind === "kv").length, sv: actions.filter((a) => a.kind === "sv").length }),
    markNotFound: async () => undefined,
  };

  while (seen < LIMIT) {
    // The pooler drops now and then (P1001 killed a 3 h run at 18 000 products): wait and ask again.
    let batch: Candidate[] = [];
    for (let attempt = 1; ; attempt++) {
      try {
        batch = await nextCandidates(after, Math.min(200, LIMIT - seen));
        break;
      } catch (err) {
        if (attempt >= 8) throw err;
        console.warn(`  candidate query failed (try ${attempt}/8), waiting 30 s:`, err instanceof Error ? err.message.split("\n")[0] : err);
        await prisma.$disconnect().catch(() => undefined);
        await sleep(30_000);
      }
    }
    if (batch.length === 0) break;
    after = batch[batch.length - 1].id;
    seen += batch.length;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (cursor < batch.length) {
          const c = batch[cursor++];
          try {
            if (APPLY) {
              const r = await fillMissingGtinsForProduct(c.id, c.styleId, { dailyMax: Math.max(0, DAILY_MAX - calls) });
              tot.kvFilled += r.kvFilled;
              tot.svFilled += r.svFilled;
              tot.fromBarcodesGg += r.fromBarcodesGg;
              tot.notFound += r.notFound;
              if (r.lookedUp) {
                tot.lookups += 1;
                calls += 1;
              }
            } else {
              const rows = await dryIo.loadRows(c.id);
              tot.wouldCopy += planGtinFill(rows, null).length;
              if (rowsNeedingLookup(rows).length > 0 && c.styleId) tot.wouldLookup += 1;
            }
            tot.products += 1;
          } catch (err) {
            console.warn(`  product ${c.id} failed:`, err instanceof Error ? err.message : err);
          }
          if (PAUSE_MS) await sleep(PAUSE_MS);
        }
      })
    );
    console.log(`  ${tot.products}/${LIMIT} products · ${JSON.stringify(tot)} · resume with --after=${after}`);
  }
  console.log(`DONE ${APPLY ? "APPLIED" : "DRY"} ${JSON.stringify(tot)} · last product id ${after}`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
