import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { scanAubonneCode } from "@/lib/aubonne/opportunity";
import { photoItem } from "@/lib/aubonne/photoVerdict";
import { readShopTags } from "@/lib/aubonne/readTags";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 12 * 1024 * 1024;

/** One photo of shelf tags → one line per style: buy or not, which sizes. */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  try {
    const file = (await req.formData()).get("photo");
    if (!(file instanceof Blob) || !file.size || file.size > MAX_BYTES) {
      return NextResponse.json({ ok: false, error: "Photo manquante ou trop lourde." }, { status: 400 });
    }
    const tags = await readShopTags(Buffer.from(await file.arrayBuffer()));
    const items = await Promise.all(tags.map(async (t) => photoItem(t, await scanAubonneCode(t.styleColor))));
    return NextResponse.json({ ok: true, items }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
