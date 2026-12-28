import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { prisma } from "@/app/lib/prisma";
import { checkStyle, loadStyleMeta } from "@/lib/aubonne/nikeStoreStock";
import { scanAubonneCode } from "@/lib/aubonne/opportunity";
import { photoItem } from "@/lib/aubonne/photoVerdict";
import { readShopTags } from "@/lib/aubonne/readTags";
import { appendScan, readPhoto, readScans, savePhoto, scansCsv, type ScanEntry } from "@/lib/aubonne/scanLog";
import type { ShopTag } from "@/lib/aubonne/tagText";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 12 * 1024 * 1024;
const NIKE_WAIT_MS = 7000;
const noStore = { "Cache-Control": "no-store" };
const unauthorized = () => NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });

/** Today's sizes on the shelf for this style, also for one the nightly scan never met. Slow or failed: keep what we have. */
async function refreshShelf(tag: ShopTag): Promise<void> {
  const known = (await loadStyleMeta(prisma, [tag.styleColor])).get(tag.styleColor);
  const check = checkStyle(prisma, tag.styleColor, { name: known?.name ?? tag.name, imageUrl: known?.imageUrl ?? null });
  await Promise.race([check, new Promise((r) => setTimeout(r, NIKE_WAIT_MS))]);
}

type Item = ScanEntry["items"][number];

async function itemFor(tag: ShopTag): Promise<Item> {
  const scan = await scanAubonneCode(tag.styleColor);
  const shelf = scan.ok ? scan.sizes.map((s) => ({ gtin: s.gtin, sizeEu: s.sizeEu, level: s.level })) : [];
  return { ...photoItem(tag, scan), retailChf: tag.retailChf, shelf };
}

/** Answer at once from what we already hold; a style the store scan never met is looked up afterwards. */
async function quickItem(tag: ShopTag): Promise<Item> {
  const known = await prisma.aubonneStoreStock.count({ where: { styleColor: tag.styleColor } });
  if (known) return itemFor(tag);
  const placeholder = photoItem(tag, { ok: false, error: "" });
  return { ...placeholder, note: "Gardé. Recherche en cours, reviens voir la liste.", retailChf: tag.retailChf, shelf: [], pending: true };
}

/** After the answer: today's sizes at Nike (and the slow lookups), written over the same scan. */
async function complete(entry: ScanEntry, tags: ShopTag[]): Promise<void> {
  const items = await Promise.all(
    tags.map(async (tag) => {
      await refreshShelf(tag).catch((err) => console.warn("aubonne photo: shelf refresh failed", tag.styleColor, err));
      return itemFor(tag).catch(() => entry.items.find((i) => i.styleColor === tag.styleColor)!);
    })
  );
  await appendScan({ ...entry, items });
}

/** One photo of shelf tags → kept on the server, then one line per style: buy or not, which sizes. */
export async function POST(req: NextRequest) {
  if (!(await getStaffRoleFromRequest(req))) return unauthorized();
  try {
    const file = (await req.formData()).get("photo");
    if (!(file instanceof Blob) || !file.size || file.size > MAX_BYTES) {
      return NextResponse.json({ ok: false, error: "Photo manquante ou trop lourde." }, { status: 400 });
    }
    const photo = Buffer.from(await file.arrayBuffer());
    const entry: ScanEntry = { id: await savePhoto(photo), at: new Date().toISOString(), items: [], error: null };
    let tags: ShopTag[] = [];
    try {
      tags = await readShopTags(photo);
      entry.items = await Promise.all(tags.map(quickItem));
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    await appendScan(entry);
    if (tags.length) void complete(entry, tags).catch((err) => console.warn("aubonne photo: completion failed", entry.id, err));
    return NextResponse.json({ ok: true, entry }, { headers: noStore });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

/** The kept list: `?csv=1` to download it, `?photo=<id>` for one photo, else the last scans, newest first. */
export async function GET(req: NextRequest) {
  if (!(await getStaffRoleFromRequest(req))) return unauthorized();
  const url = new URL(req.url);
  const id = url.searchParams.get("photo");
  if (id) {
    const photo = await readPhoto(id);
    if (!photo) return new NextResponse(null, { status: 404 });
    return new NextResponse(new Uint8Array(photo), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
  }
  const scans = await readScans();
  if (url.searchParams.get("csv")) {
    return new NextResponse(`\uFEFF${scansCsv(scans)}`, {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="aubonne-scans.csv"', ...noStore },
    });
  }
  return NextResponse.json({ ok: true, entries: scans.slice(-80).reverse(), total: scans.length }, { headers: noStore });
}
