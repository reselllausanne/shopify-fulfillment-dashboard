import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { SAV_ACTIONS_OFF, isSavActionsEnabled } from "@/lib/sav/actions";
import { ExchangeError, convertReturnToExchange, exchangeOptions, releaseExchange } from "@/lib/sav/exchange";
import { customerPaysFrom } from "@/shopify/returns/exchangeOffer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Size exchange from the SAV order file (lib/sav/exchange.ts).
 *   GET  ?file=<return file id>                         the sizes to offer, with the difference
 *   POST { file, variantId, customerPays?, buyByHand? } turn the return into an exchange (nothing bought yet);
 *                                                       customerPays: what is asked of a dearer size (0 = offered)
 *   POST { file, action: "release" }                    validate it although the pair was not ok at the check
 * Writes go to the shop only when SAV_ACTIONS_ENABLED is on, like the other SAV actions.
 */
const ROLES = new Set(["sav", "admin"]);
const WHO: Record<string, string> = { sav: "SAV", admin: "Admin" };

function failure(err: unknown) {
  if (err instanceof ExchangeError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
  console.error("[sav-exchange]", (err as Error)?.message ?? err);
  return NextResponse.json({ ok: false, error: "L'échange n'a pas abouti : vérifier le retour dans Shopify avant de recommencer." }, { status: 500 });
}

export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role || !ROLES.has(role)) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  const file = String(req.nextUrl.searchParams.get("file") ?? "").slice(0, 80);
  if (!file) return NextResponse.json({ ok: false, error: "Dossier manquant." }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, enabled: isSavActionsEnabled(), ...(await exchangeOptions(file)) });
  } catch (err) {
    return failure(err);
  }
}

export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role || !ROLES.has(role)) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  if (!isSavActionsEnabled()) return NextResponse.json({ ok: false, error: `${SAV_ACTIONS_OFF} : rien n'a été fait.` }, { status: 403 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const file = String(body?.file ?? "").slice(0, 80);
  if (!file) return NextResponse.json({ ok: false, error: "Demande illisible." }, { status: 400 });
  const by = WHO[role] ?? role;
  try {
    if (body?.action === "release") {
      const done = await releaseExchange({ fileId: file, by, force: true });
      return NextResponse.json({ ok: true, message: done.message, state: done.state });
    }
    const customerPays = customerPaysFrom(body?.customerPays);
    if (customerPays === undefined) return NextResponse.json({ ok: false, error: "Montant à payer par le client illisible." }, { status: 400 });
    const publicBaseUrl = String(process.env.RETURNS_PUBLIC_BASE_URL || "").trim() || req.nextUrl.origin;
    const done = await convertReturnToExchange({ fileId: file, variantId: String(body?.variantId ?? ""), by, publicBaseUrl, customerPays, buyByHand: body?.buyByHand === true, role });
    return NextResponse.json({ ok: true, message: done.message, released: done.released });
  } catch (err) {
    return failure(err);
  }
}
