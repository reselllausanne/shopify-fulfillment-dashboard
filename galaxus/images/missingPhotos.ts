import fs from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { hostSupplierImage } from "@/galaxus/images/imageHosting";
import { probeImageDimensions } from "@/galaxus/kickdb/imageDimensionProbe";
import { goatHeroCandidates } from "@/scripts/lib/goatHeroCandidate";

/**
 * StockX has no photo for some products and sends its grey « no image » picture. Galaxus refuses it (« The image is a
 * logo or a placeholder », 1,903 products on 2026-12-28; 4,687 sizes on sale carried it). Once a day, those products get
 * GOAT's photos of the exact same style code: hosted once per product as JPEG, then set on each of its sizes.
 *
 * A StockX import without a photo leaves `images` alone (bulkSql.ts), so the photo stays; if StockX publishes one later,
 * its own list takes over. The values replaced are appended to .data/missing-photos-backup.jsonl.
 */
const DATA = path.join(process.cwd(), ".data");
const STATE_FILE = path.join(DATA, "missing-photos.json");
const BACKUP_FILE = path.join(DATA, "missing-photos-backup.jsonl");
const DAY = 24 * 3_600_000;
const RETRY_MS = 30 * DAY;
const MIN_PX = 500;
const MAX_PHOTOS = 5;

type State = { lastRunAt?: string; notFound?: Record<string, string> };
type Product = { id: string; styleId: string };
type Variant = {
  supplierVariantId: string;
  images: unknown;
  sourceImageUrl: string | null;
  hostedImageUrl: string | null;
  imageSyncStatus: string | null;
  imageVersion: number;
};

/** Pure: products to look up now; one GOAT does not have is asked again after 30 days. */
export function dueProducts(products: Product[], notFound: Record<string, string>, now: Date): Product[] {
  return products.filter((p) => p.styleId.trim() && !(now.getTime() - Date.parse(notFound[p.id] ?? "") < RETRY_MS));
}

/** GOAT also has empty pictures (90 px): the first photo must be a real one, the others are dropped if too small. */
export async function usablePhotos(
  urls: string[],
  probe: (url: string) => Promise<{ ok: boolean; longEdge: number | null }> = (u) => probeImageDimensions(u, { minPx: MIN_PX })
): Promise<string[]> {
  const kept: string[] = [];
  for (const url of [...new Set(urls)].slice(0, MAX_PHOTOS)) {
    const size = await probe(url).catch(() => null);
    const real = Boolean(size?.ok && (size.longEdge ?? 0) >= MIN_PX);
    if (real) kept.push(url);
    else if (kept.length === 0) return [];
  }
  return kept;
}

const NO_PHOTO = Prisma.sql`(
  s."images"::text ILIKE '%placeholder%'
  OR (s."images" IS NULL AND (s."sourceImageUrl" IS NULL OR s."sourceImageUrl" ILIKE '%placeholder%'))
)`;

async function productsWithoutPhoto(): Promise<Product[]> {
  return prisma.$queryRaw<Product[]>`
    SELECT DISTINCT p."id", p."styleId"
    FROM "public"."KickDBProduct" p
    JOIN "public"."KickDBVariant" v ON v."productId" = p."id"
    JOIN "public"."SupplierVariant" s ON s."supplierVariantId" = 'stx_' || v."kickdbVariantId"
    WHERE p."imageUrl" ILIKE '%placeholder%' AND COALESCE(p."styleId", '') <> ''
      AND s."stock" > 0 AND s."gtin" IS NOT NULL AND ${NO_PHOTO}`;
}

async function variantsWithoutPhoto(productId: string): Promise<Variant[]> {
  return prisma.$queryRaw<Variant[]>`
    SELECT s."supplierVariantId", s."images", s."sourceImageUrl", s."hostedImageUrl", s."imageSyncStatus", s."imageVersion"
    FROM "public"."KickDBVariant" v
    JOIN "public"."SupplierVariant" s ON s."supplierVariantId" = 'stx_' || v."kickdbVariantId"
    WHERE v."productId" = ${productId} AND ${NO_PHOTO}`;
}

async function setPhotos(variants: Variant[], urls: string[], now: Date): Promise<void> {
  const version = Math.max(...variants.map((v) => v.imageVersion ?? 1)) + 1;
  const hosted = await hostSupplierImage({ supplierVariantId: variants[0].supplierVariantId, sourceImageUrl: urls[0], imageVersion: version });
  await fs.appendFile(BACKUP_FILE, variants.map((v) => JSON.stringify({ at: now.toISOString(), ...v }) + "\n").join(""));
  await prisma.supplierVariant.updateMany({
    where: { supplierVariantId: { in: variants.map((v) => v.supplierVariantId) } },
    data: {
      images: urls,
      sourceImageUrl: urls[0],
      hostedImageUrl: hosted.publicUrl,
      imageSyncStatus: "SYNCED",
      imageSyncError: null,
      imageVersion: version,
      imageLastSyncedAt: now,
    },
  });
}

export type MissingPhotosResult = { products: number; asked: number; filled: number; variants: number; notFound: number; failed: number };

export async function fillMissingPhotos(options: { limit?: number; concurrency?: number; now?: Date } = {}): Promise<MissingPhotosResult> {
  const now = options.now ?? new Date();
  const state: State = await fs.readFile(STATE_FILE, "utf8").then((t) => JSON.parse(t) as State).catch(() => ({}));
  const notFound = state.notFound ?? {};
  const products = await productsWithoutPhoto();
  const todo = dueProducts(products, notFound, now).slice(0, options.limit ?? 1_500);
  const r: MissingPhotosResult = { products: products.length, asked: todo.length, filled: 0, variants: 0, notFound: 0, failed: 0 };
  let next = 0;
  const errors = new Set<string>();
  const worker = async () => {
    while (next < todo.length) {
      const p = todo[next++];
      try {
        const urls = await usablePhotos((await goatHeroCandidates({ sku: p.styleId }))?.urls ?? []);
        if (urls.length === 0) {
          notFound[p.id] = now.toISOString();
          r.notFound += 1;
          continue;
        }
        const variants = await variantsWithoutPhoto(p.id);
        if (variants.length === 0) continue;
        await setPhotos(variants, urls, now);
        delete notFound[p.id];
        r.filled += 1;
        r.variants += variants.length;
      } catch (err) {
        r.failed += 1; // asked again tomorrow
        errors.add((err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 160));
      }
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? 4 }, worker));
  await fs.writeFile(STATE_FILE, JSON.stringify({ lastRunAt: now.toISOString(), notFound } satisfies State));
  if (errors.size) console.warn("[missing-photos] errors", [...errors].slice(0, 5));
  return r;
}

export function startMissingPhotosLoop(): void {
  if (process.env.MISSING_PHOTOS === "0") return;
  const run = async () => {
    try {
      const last = await fs.readFile(STATE_FILE, "utf8").then((t) => (JSON.parse(t) as State).lastRunAt).catch(() => undefined);
      if (!last || Date.now() - Date.parse(last) >= DAY) console.info("[missing-photos] done", await fillMissingPhotos());
    } catch (err) {
      console.error("[missing-photos] loop", err instanceof Error ? err.message : String(err));
    } finally {
      setTimeout(() => void run(), 60 * 60_000).unref?.();
    }
  };
  setTimeout(() => void run(), 4 * 60_000).unref?.();
}
