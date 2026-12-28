import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { CHANNELS, type Channel } from "@/lib/channelSwitch/blocks";
import { ChannelSwitchError, listProducts, setChannel, type Deps, type Show } from "@/lib/channelSwitch/service";
import { realChannelShop } from "@/lib/channelSwitch/shop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** « Où c'est en vente » (Admin): per product, Galaxus / site / Decathlon, and the switch of each. */
const deps = (): Deps => ({
  q: (sql, params = []) => prisma.$queryRawUnsafe(sql, ...params),
  exec: (sql, params = []) => prisma.$executeRawUnsafe(sql, ...params),
  shop: realChannelShop(),
});
const SHOWS: Show[] = ["ALL", "NOT_GALAXUS", "NOT_SHOPIFY", "NOT_DECATHLON", "REMOVED"];
const isAdmin = async (req: NextRequest) => (await getStaffRoleFromRequest(req)) === "admin";
const refused = () => NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: 403 });
const failed = (e: unknown) => {
  const expected = e instanceof ChannelSwitchError;
  if (!expected) console.error("[channel-switch] request failed", e);
  return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "Erreur inconnue." }, { status: expected ? 400 : 500 });
};

export async function GET(req: NextRequest) {
  if (!(await isAdmin(req))) return refused();
  const p = req.nextUrl.searchParams;
  const show = p.get("show") as Show;
  try {
    const r = await listProducts(deps(), { search: p.get("search") ?? "", catalogue: p.get("catalogue") === "1", owner: p.get("owner") || undefined, show: SHOWS.includes(show) ? show : "ALL", offset: Number(p.get("offset") ?? 0) });
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return failed(e);
  }
}

export async function POST(req: NextRequest) {
  if (!(await isAdmin(req))) return refused();
  const body = (await req.json().catch(() => ({}))) as { key?: unknown; channel?: unknown; on?: unknown };
  if (typeof body.key !== "string" || typeof body.on !== "boolean" || !CHANNELS.includes(body.channel as Channel)) return NextResponse.json({ ok: false, error: "Demande incomplète." }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, product: await setChannel(deps(), { key: body.key, channel: body.channel as Channel, on: body.on, actor: "admin" }) });
  } catch (e) {
    return failed(e);
  }
}
