/**
 * Repair the Shopify pages made from warehouse data (WarehouseShopifyCreation via "data") before names and pictures
 * were cleaned: a search thumbnail as only photo (92 px), a listing name ("… - BRICKshop LEGO 4090…",
 * "Happy Plugs. Varenummer"), a LEGO set typed "Sneakers".
 *
 *   npx tsx scripts/warehouse/repair-data-pages.ts           # dry run: what would change, nothing written
 *   npx tsx scripts/warehouse/repair-data-pages.ts --live    # writes title, photos, type
 *   options: --product=<id>[,<id>] only these pages
 *
 * Photos: replaced only when the page's largest photo is under 500 px AND Google Images gives at least one real
 * photo of the model (≥ 600 px, title naming it, no marketplace). Name: replaced only when the cleaned name differs
 * and is not junk; a junk name with nothing better is reported, never invented.
 */
import "dotenv/config";
import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { enrichBarcode } from "@/lib/warehouseCatalog/enrich";
import { cleanOnlineName, isJunkName, isThumbnailUrl } from "@/lib/warehouseCatalog/onlineName";
import { categoryOf, kindOf } from "@/lib/warehouseChannelStock/createMissingPlan";

/**
 * Names read on 2026-12-23 from the Google results for these barcodes (the listing names were only a company or a
 * shelf label). One-off: new pages with such names now wait for data instead of being created.
 */
const NAME_FIXES: Record<string, { title: string; vendor: string }> = {
  "8716683145809": { title: "BBB Cycling DiscStop HP BBS-80S – plaquettes de frein SRAM Maven", vendor: "BBB Cycling" },
  "4012927163788": { title: "Yu-Gi-Oh! Structure Deck: Fire Kings (DE)", vendor: "Konami" },
  "7350116012934": { title: "Happy Plugs Joy – écouteurs sans fil violet", vendor: "Happy Plugs" },
  "460025527010": { title: "Fear of God Essentials Sweatshort Dark Oatmeal", vendor: "Fear of God Essentials" },
};

/**
 * Photos checked by eye on 2026-12-23 against the page's current thumbnail (same model, same colour). Pages not
 * listed keep their photos: the photos found were another colour (New Balance 9060 GS, The North Face beanie,
 * Happy Plugs Joy) or another size (Arcane Tinmen sleeves).
 */
const PHOTO_PICKS: Record<string, string[]> = {
  "15465392308610": [
    "https://m.media-amazon.com/images/G/01/Shopbop/p/prod/products/nwbal/nwbal30913151f1/nwbal30913151f1_1789397011105_2-0.jpg",
  ],
  "15466997776770": [
    "https://image.goat.com/transform/v1/attachments/product_template_additional_pictures/images/081/483/769/original/1090075_01.jpg.jpeg?action=crop&width=750",
  ],
  "15467371069826": [
    "https://www.lego.com/cdn/cs/set/assets/blt35f993edf5ea0a68/blt0c9a5b3d2d2eeef8-40904_Prod.png?fit=crop&quality=80&width=800&height=800&dpr=1",
    "https://www.lego.com/cdn/cs/set/assets/blt8ba0cfdbc3239230/blt0c9a5b3d2d2eeef8-40904_Lifestyle_Envr.jpg?fit=bounds&quality=80&width=800&height=800&dpr=1",
    "https://www.lego.com/cdn/cs/set/assets/bltdc9bf5b41a4a54da/blt0c9a5b3d2d2eeef8-40904_Box5_v39_en-us.png?fit=bounds&quality=80&width=800&height=800&dpr=1",
    "https://www.lego.com/cdn/cs/set/assets/blt8270c042f027b8cb/blt0c9a5b3d2d2eeef8-40904_Lifestyle_Cons_1.jpg?fit=crop&quality=80&width=800&height=800&dpr=1",
  ],
  "15467393614210": [
    "https://images.bike24.com/i/mb/f3/17/7f/2905738002-8716683145809-bbb-cycling-discstop-bbs-80s-hp-sintered-bremsbelaege-3-2005667.jpg",
  ],
  "15467393646978": [
    "https://m.media-amazon.com/images/I/81nO-iTCSUL.jpg",
    "https://m.media-amazon.com/images/I/917jZzitDlL.jpg",
  ],
  "15467408425346": [
    "https://media.elv.com/master/102643_main.jpg",
    "https://media.elv.com/pdsquare/102643_p03_frei.jpg",
    "https://media.elv.com/pdsquare/102643_pt01.jpg",
  ],
  "15467425137026": [
    "https://store.asmodee.com/cdn/shop/files/LOG007502EN-image0_2000_400x@2x.jpg?v=1764798930",
    "https://store.asmodee.com/cdn/shop/files/LOG007502EN-image1_2000_400x@2x.jpg?v=1776191224",
    "https://www.cherrytreelane.ca/cdn/shop/files/LOG007502EN_4-Z.jpg?v=1791484423&width=1445",
  ],
};

type Media = { id: string; width: number; url: string };
type Page = { id: string; title: string; vendor: string; productType: string; status: string; media: Media[]; barcodes: string[] };

const READ = `query($id: ID!) { product(id: $id) {
  id title vendor productType status
  media(first: 20) { nodes { id ... on MediaImage { image { width url } } } }
  variants(first: 50) { nodes { barcode } }
} }`;

const UPDATE = `mutation($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
  productUpdate(product: $product, media: $media) { product { id } userErrors { field message } }
}`;

const DELETE_MEDIA = `mutation($productId: ID!, $mediaIds: [ID!]!) {
  productDeleteMedia(productId: $productId, mediaIds: $mediaIds) { deletedMediaIds mediaUserErrors { message } }
}`;

async function readPage(id: string): Promise<Page | null> {
  const r = await shopifyGraphQL<{ product: any }>(READ, { id });
  const p = r.data?.product;
  if (!p) return null;
  return {
    id: p.id,
    title: p.title,
    vendor: p.vendor,
    productType: p.productType,
    status: p.status,
    media: (p.media?.nodes ?? []).filter((m: any) => m.image).map((m: any) => ({ id: m.id, width: Number(m.image.width) || 0, url: m.image.url })),
    barcodes: (p.variants?.nodes ?? []).map((v: any) => String(v.barcode ?? "")).filter(Boolean),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const live = args.includes("--live");
  const only = args.find((a) => a.startsWith("--product="))?.split("=")[1]?.split(",").filter(Boolean) ?? [];
  const rows = await prisma.$queryRawUnsafe<Array<{ productId: string; gtin: string }>>(
    `SELECT DISTINCT ON ("productId") "productId", gtin FROM "WarehouseShopifyCreation"
      WHERE via = 'data' AND status = 'DONE' AND "productId" IS NOT NULL ORDER BY "productId", "createdAt"`
  );
  const ids = rows.filter((r) => !only.length || only.some((o) => r.productId.endsWith(`/${o}`) || r.productId === o));
  console.log(`${live ? "LIVE" : "DRY"} | ${ids.length} pages made from warehouse data`);
  let changed = 0;
  for (const row of ids) {
    const page = await readPage(row.productId);
    if (!page) {
      console.log(`  ${row.productId}: gone`);
      continue;
    }
    const fix = NAME_FIXES[row.gtin.replace(/^0+/, "")] ?? null;
    const brand = fix?.vendor ?? (page.vendor && page.vendor !== "Resell Lausanne" ? page.vendor : null);
    const cleaned = cleanOnlineName(page.title);
    const maxWidth = Math.max(0, ...page.media.map((m) => m.width));
    const smallPhotos = maxWidth < 500;
    // A different dash is not a new name: rename only when the words change.
    const sameWords = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9à-ÿ]+/g, " ").trim() === b.toLowerCase().replace(/[^a-z0-9à-ÿ]+/g, " ").trim();
    let newTitle: string | null = fix ? fix.title : cleaned && !sameWords(cleaned, page.title) && !isJunkName(cleaned, brand) ? cleaned : null;
    const newVendor = fix && fix.vendor !== page.vendor ? fix.vendor : null;
    const nameForSearch = newTitle ?? (isJunkName(cleaned, brand) ? null : cleaned);
    let photos: string[] = [];
    let found: Awaited<ReturnType<typeof enrichBarcode>> | null = null;
    if (smallPhotos || !nameForSearch) {
      found = await enrichBarcode({ gtin: row.gtin, name: nameForSearch, brand, styleCode: null }).catch(() => null);
      photos = (found?.images ?? []).filter((u) => !isThumbnailUrl(u));
      if (!nameForSearch && found?.name && !isJunkName(found.name, brand)) newTitle = found.name;
    }
    const kindName = newTitle ?? page.title;
    const kind = kindOf({ name: kindName, brand, sizeLabel: null } as any);
    const cat = categoryOf(kind, kindName);
    const newType = page.productType === "Sneakers" && kind !== "shoes" ? cat.productType : null;

    const notes: string[] = [];
    if (newTitle) notes.push(`titre « ${page.title} » → « ${newTitle} »`);
    else if (isJunkName(cleaned, brand)) notes.push(`titre illisible « ${page.title} », rien de mieux trouvé`);
    if (smallPhotos) notes.push(photos.length ? `photos ${maxWidth}px → ${photos.length} photo(s) ≥ 600 px` : `photos ${maxWidth}px, aucune vraie photo trouvée`);
    if (newType) notes.push(`type ${page.productType} → ${newType}`);
    if (newVendor) notes.push(`marque « ${page.vendor} » → « ${newVendor} »`);
    console.log(`  ${page.id.split("/").pop()} ${row.gtin} | ${notes.join(" | ") || "rien à changer"}`);
    if (!live && smallPhotos) for (const u of photos.slice(0, 4)) console.log(`      PHOTO ${page.id.split("/").pop()} ${u}`);
    if (smallPhotos && photos.length && !PHOTO_PICKS[page.id.split("/").pop()!]) notes.push("photos trouvées non vérifiées : gardées telles quelles");
    if (!live || (!newTitle && !newType && !newVendor && !(smallPhotos && PHOTO_PICKS[page.id.split("/").pop()!]))) continue;

    const product: Record<string, unknown> = { id: page.id };
    if (newTitle) {
      product.title = newTitle;
      product.seo = { title: newTitle.slice(0, 70) };
    }
    if (newVendor) product.vendor = newVendor;
    if (newType) {
      product.productType = newType;
      if (cat.categoryId) product.category = cat.categoryId;
    }
    const picked = PHOTO_PICKS[page.id.split("/").pop()!] ?? [];
    const media =
      smallPhotos && picked.length
        ? picked.map((url, i) => ({ originalSource: url, mediaContentType: "IMAGE", alt: `${newTitle ?? page.title}${picked.length > 1 ? `, photo ${i + 1}` : ""}`.slice(0, 512) }))
        : null;
    const r = await shopifyGraphQL<{ productUpdate: { userErrors: Array<{ message: string }> } }>(UPDATE, { product, media });
    const errs = [...(r.errors ?? []).map((e) => e.message), ...(r.data?.productUpdate?.userErrors ?? []).map((e) => e.message)];
    if (errs.length) {
      console.log(`    refusé : ${errs.join("; ")}`);
      continue;
    }
    if (media && page.media.length) {
      // The new photos are attached: the thumbnails go.
      const d = await shopifyGraphQL<{ productDeleteMedia: { mediaUserErrors: Array<{ message: string }> } }>(DELETE_MEDIA, {
        productId: page.id,
        mediaIds: page.media.map((m) => m.id),
      });
      const de = d.data?.productDeleteMedia?.mediaUserErrors ?? [];
      if (de.length) console.log(`    anciennes photos gardées : ${de.map((e) => e.message).join("; ")}`);
    }
    changed += 1;
  }
  console.log(`${changed} page(s) written`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
