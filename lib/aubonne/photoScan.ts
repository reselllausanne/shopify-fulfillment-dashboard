/** A photo's tags → what we keep: price, sizes on the shelf, verdict. Used by the route and by re-reading kept photos. */
import { prisma } from "@/app/lib/prisma";
import { checkStyle, loadStyleMeta } from "./nikeStoreStock";
import { scanAubonneCode } from "./opportunity";
import { photoItem } from "./photoVerdict";
import { appendScan, type ScanEntry } from "./scanLog";
import type { ShopTag } from "./tagText";

const NIKE_WAIT_MS = 7000;
type Item = ScanEntry["items"][number];

/** A code we already hold, from the store scan or the catalogue. */
export async function isKnownStyle(styleColor: string): Promise<boolean> {
  if (await prisma.aubonneStoreStock.count({ where: { styleColor } })) return true;
  return (await prisma.kickDBProduct.count({ where: { styleId: styleColor } })) > 0;
}

/** Today's sizes on the shelf for this style, also for one the nightly scan never met. Slow or failed: keep what we have. */
async function refreshShelf(tag: ShopTag): Promise<void> {
  const known = (await loadStyleMeta(prisma, [tag.styleColor])).get(tag.styleColor);
  const check = checkStyle(prisma, tag.styleColor, { name: known?.name ?? tag.name, imageUrl: known?.imageUrl ?? null });
  await Promise.race([check, new Promise((r) => setTimeout(r, NIKE_WAIT_MS))]);
}

async function itemFor(tag: ShopTag): Promise<Item> {
  const scan = await scanAubonneCode(tag.styleColor);
  const shelf = scan.ok ? scan.sizes.map((s) => ({ gtin: s.gtin, sizeEu: s.sizeEu, level: s.level })) : [];
  return { ...photoItem(tag, scan), retailChf: tag.retailChf, shelf };
}

/** Answer at once from what we already hold; a style the store scan never met is looked up afterwards. */
export async function quickItem(tag: ShopTag): Promise<Item> {
  const known = await prisma.aubonneStoreStock.count({ where: { styleColor: tag.styleColor } });
  if (known) return itemFor(tag);
  const placeholder = photoItem(tag, { ok: false, error: "" });
  return { ...placeholder, note: "Gardé, recherche en cours.", retailChf: tag.retailChf, shelf: [], pending: true };
}

/** After the answer: today's sizes at Nike (and the slow lookups), written over the same scan. */
export async function completeScan(entry: ScanEntry, tags: ShopTag[]): Promise<void> {
  const items = await Promise.all(
    tags.map(async (tag) => {
      await refreshShelf(tag).catch((err) => console.warn("aubonne photo: shelf refresh failed", tag.styleColor, err));
      return itemFor(tag).catch(() => entry.items.find((i) => i.styleColor === tag.styleColor)!);
    })
  );
  await appendScan({ ...entry, items });
}
