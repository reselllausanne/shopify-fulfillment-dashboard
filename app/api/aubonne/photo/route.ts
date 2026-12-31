import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { readSimEvents, readSimState, simReport } from "@/lib/aubonne/listingSim";
import { completeScan, isKnownStyle, quickItem } from "@/lib/aubonne/photoScan";
import { readShopTags } from "@/lib/aubonne/readTags";
import { appendScan, readPhoto, readScans, savePhoto, scansCsv, type ScanEntry } from "@/lib/aubonne/scanLog";
import type { ShopTag } from "@/lib/aubonne/tagText";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 12 * 1024 * 1024;
const noStore = { "Cache-Control": "no-store" };
const unauthorized = () => NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });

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
      tags = await readShopTags(photo, isKnownStyle);
      entry.items = await Promise.all(tags.map(quickItem));
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    await appendScan(entry);
    if (tags.length) void completeScan(entry, tags).catch((err) => console.warn("aubonne photo: completion failed", entry.id, err));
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
  if (url.searchParams.get("sim")) {
    const report = simReport(await readSimState(), await readSimEvents());
    return new NextResponse(report, { headers: { "Content-Type": "text/plain; charset=utf-8", ...noStore } });
  }
  const scans = await readScans();
  if (url.searchParams.get("csv")) {
    return new NextResponse(`\uFEFF${scansCsv(scans)}`, {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="aubonne-scans.csv"', ...noStore },
    });
  }
  return NextResponse.json({ ok: true, entries: scans.slice(-80).reverse(), total: scans.length }, { headers: noStore });
}
