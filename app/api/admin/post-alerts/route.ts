import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { loadPostAlerts } from "@/lib/lostParcel/postAlerts";
import { fetchSwissPostMailpieceEvents, fetchSwissPostMailpiecesByIds } from "@/lib/swissPost";
import { toSwissPostMailpieceId } from "@/lib/swissPostTracking";

export type PostEvent = { at: string | null; code: string | null; text: string | null; place: string | null };

/** Every event La Poste has under one parcel number (all its mailpieces: a parcel sent back keeps its number), oldest first. */
async function eventsOf(number: string): Promise<PostEvent[]> {
  const id = toSwissPostMailpieceId(number);
  if (!id) return [];
  const res = await fetchSwissPostMailpiecesByIds([id]);
  if (!res.ok && res.status !== 404) throw new Error(`La Poste répond ${res.status}`);
  const keys = ((res.data?.mailpieces ?? []) as Array<{ mailpieceKey?: string }>).map((m) => m.mailpieceKey).filter((k): k is string => Boolean(k));
  const out: PostEvent[] = [];
  for (const key of keys) {
    const ev = await fetchSwissPostMailpieceEvents(key);
    const list = (Array.isArray(ev.data) ? ev.data : (ev.data?.events ?? [])) as Array<Record<string, unknown>>;
    for (const e of list) {
      const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
      out.push({
        at: str(e.timestamp) ?? str(e.eventTimestamp),
        code: str(e.eventCode) ?? (e.code != null ? String(e.code) : null),
        text: str(e.title) ?? str(e.description),
        place: str((e.location as Record<string, unknown> | undefined)?.name) ?? str(e.city),
      });
    }
  }
  return out.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The parcels sent with La Poste that stopped moving (owner and SAV). */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401 });
  try {
    const number = req.nextUrl.searchParams.get("events")?.trim();
    if (number) return NextResponse.json({ ok: true, events: await eventsOf(number) }, { headers: { "Cache-Control": "no-store" } });
    return NextResponse.json({ ok: true, ...(await loadPostAlerts()) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message.slice(0, 200) : String(err) }, { status: 502 });
  }
}
