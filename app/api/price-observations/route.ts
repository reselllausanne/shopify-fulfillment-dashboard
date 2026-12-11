import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { normalizeGtin, normalizeSourceKind, parseObservationInput, type PriceObservationView } from "@/lib/priceObservations/normalize";
import { MISSING_TABLE_MESSAGE, createPriceObservation, deleteStoreCapture, isMissingTableError, listPriceObservations, priceHistory } from "@/lib/priceObservations/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type PriceObservationsAnswer = { ok: true; observations: PriceObservationView[] } | { ok: false; error: string };
export type PriceObservationCreated = { ok: true; observation: PriceObservationView } | { ok: false; error: string };

const NO_STORE = { "Cache-Control": "no-store" };
const answer = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

function failure(err: unknown, what: string) {
  if (isMissingTableError(err)) return answer({ ok: false, error: MISSING_TABLE_MESSAGE }, 503);
  console.error(`[price-observations] ${what}:`, err instanceof Error ? err.message : String(err));
  return answer({ ok: false, error: "Erreur technique : réessayer." }, 500);
}

/**
 * Price observations, for the staff (admin, logistics; auth: proxy.ts).
 *   GET ?gtin=…&view=latest       price history of a barcode: latest priced sighting per source, cheapest first
 *   GET ?sourceKind=…&since=ISO   the list, newest first (filters: gtin, sourceKind, since, limit ≤ 300); a barcode
 *                                or a source kind is required, so the read stays on an index
 */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return answer({ ok: false, error: "Non connecté." }, 401);
  const q = new URL(req.url).searchParams;
  const gtinRaw = q.get("gtin");
  const gtin = gtinRaw ? normalizeGtin(gtinRaw) : null;
  if (gtinRaw && !gtin) return answer({ ok: false, error: "Code-barres illisible." }, 400);
  try {
    if (q.get("view") === "latest") {
      if (!gtin) return answer({ ok: false, error: "Code-barres manquant." }, 400);
      return answer({ ok: true, observations: await priceHistory(prisma, gtin) } satisfies PriceObservationsAnswer);
    }
    const kindRaw = q.get("sourceKind");
    const sourceKind = kindRaw ? normalizeSourceKind(kindRaw) : null;
    if (kindRaw && !sourceKind) return answer({ ok: false, error: "Type de source inconnu." }, 400);
    if (!gtin && !sourceKind) return answer({ ok: false, error: "Filtre manquant : code-barres ou type de source." }, 400);
    const sinceRaw = q.get("since");
    const since = sinceRaw ? new Date(sinceRaw) : null;
    if (since && Number.isNaN(since.getTime())) return answer({ ok: false, error: "Date de début illisible." }, 400);
    const limit = Number(q.get("limit") ?? 100);
    const observations = await listPriceObservations(prisma, { gtin, sourceKind, since, limit: Number.isFinite(limit) ? limit : 100 });
    return answer({ ok: true, observations } satisfies PriceObservationsAnswer);
  } catch (err) {
    return failure(err, "list");
  }
}

/** One observation: a price seen in a store (default), on a site, or a supplier line. Who: the operator named, else the role. */
export async function POST(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return answer({ ok: false, error: "Non connecté." }, 401);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return answer({ ok: false, error: "Requête illisible." }, 400);
  const parsed = parseObservationInput(body, { now: new Date(), defaultKind: "store_manual" });
  if (!parsed.ok) return answer({ ok: false, error: parsed.error }, 400);
  try {
    const observation = await createPriceObservation(prisma, { ...parsed.value, observedBy: parsed.value.observedBy ?? role });
    return answer({ ok: true, observation } satisfies PriceObservationCreated, 201);
  } catch (err) {
    return failure(err, "create");
  }
}

/** ?id=… — takes back a store capture typed by mistake, within 24 hours. Nothing else is ever deleted. */
export async function DELETE(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return answer({ ok: false, error: "Non connecté." }, 401);
  const id = String(new URL(req.url).searchParams.get("id") ?? "").trim();
  if (!id) return answer({ ok: false, error: "Relevé manquant." }, 400);
  try {
    const deleted = await deleteStoreCapture(prisma, id);
    if (!deleted) return answer({ ok: false, error: "Seul un relevé magasin de moins de 24 h peut être supprimé." }, 409);
    return answer({ ok: true });
  } catch (err) {
    return failure(err, "delete");
  }
}
