import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { isWarehouseShipLive } from "@/lib/warehouse/config";

/**
 * « Mode à blanc » of the warehouse screens (docs/warehouse/SHADOW-MODE.md).
 *
 * The warehouse screens (Emballage, Prélèvement) ship through the SAME channel routes as the /scan screens. Each of
 * their calls carries a marker (header `x-resell-origin: warehouse` and body field `origin: "warehouse"`). While
 * WAREHOUSE_SHIP_LIVE is off, a channel route that sees the marker answers here, BEFORE any external call or state
 * change: no label, no fulfillment, no e-mail, no EDI, no marketplace call. A call without the marker (the /scan
 * screens) is never touched.
 */

export const WAREHOUSE_ORIGIN_HEADER = "x-resell-origin";
export const WAREHOUSE_ORIGIN = "warehouse";
export const SHADOW_MESSAGE = "Mode à blanc : rien n'a été expédié ni facturé.";

export type ShadowAnswer = {
  ok: true;
  shadow: true;
  status: "SHADOW";
  message: string;
  wouldDo: Record<string, unknown>;
};

/** True when the request comes from the warehouse module (header or JSON body marker). Never consumes the body. */
export async function isWarehouseOriginRequest(req: Request): Promise<{ marked: boolean; body: Record<string, unknown> | null }> {
  const header = String(req.headers.get(WAREHOUSE_ORIGIN_HEADER) ?? "").trim().toLowerCase();
  let body: Record<string, unknown> | null = null;
  const method = String(req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    try {
      const parsed = await req.clone().json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      body = null;
    }
  }
  const bodyMarked = String(body?.origin ?? "").trim().toLowerCase() === WAREHOUSE_ORIGIN;
  return { marked: header === WAREHOUSE_ORIGIN || bodyMarked, body };
}

/**
 * Call first in a channel route. Returns the shadow answer to send back, or null to go on as usual (no marker, or
 * WAREHOUSE_SHIP_LIVE on). `describe` summarises what the route would have done from the request body.
 */
export async function warehouseShadowGate(
  req: Request,
  route: string,
  describe: (body: Record<string, unknown>) => Record<string, unknown>
): Promise<NextResponse<ShadowAnswer> | null> {
  const { marked, body } = await isWarehouseOriginRequest(req);
  if (!marked || isWarehouseShipLive()) return null;
  const input = body ?? {};
  let wouldDo: Record<string, unknown>;
  try {
    wouldDo = { route, ...describe(input) };
  } catch {
    wouldDo = { route };
  }
  console.info("[warehouse-shadow] blocked", JSON.stringify(wouldDo));
  try {
    await prisma.warehouseOperation.create({
      data: {
        opKey: `shadow:${randomUUID()}`,
        kind: "SHADOW_SHIP",
        requestHash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
        status: "SHADOW",
        result: wouldDo as object,
        actorRole: null,
      },
    });
  } catch (err) {
    // The audit row is a courtesy: the answer stays « à blanc » even when it cannot be written.
    console.warn("[warehouse-shadow] audit row not written:", (err as Error)?.message ?? err);
  }
  return NextResponse.json({ ok: true, shadow: true, status: "SHADOW", message: SHADOW_MESSAGE, wouldDo });
}
