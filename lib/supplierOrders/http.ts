import { NextResponse, type NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest, type StaffRole } from "@/app/lib/staffAuth";
import { supplierTablesExist } from "./orders";
import { SupplierOrderError } from "./status";

/** Shared by the /api/supplier-orders routes: staff only (admin or logistics; proxy.ts checks first), JSON answers. */

const NO_STORE = { "Cache-Control": "no-store" };
let tablesSeen = false;

export type Gate = { role: StaffRole; response?: undefined } | { role?: undefined; response: NextResponse };

export async function staffGate(req: NextRequest): Promise<Gate> {
  const role = await getStaffRoleFromRequest(req);
  if (!role) return { response: NextResponse.json({ ok: false, error: "Non connecté." }, { status: 401, headers: NO_STORE }) };
  if (!tablesSeen) {
    tablesSeen = await supplierTablesExist(prisma);
    if (!tablesSeen) {
      return {
        response: NextResponse.json({ ok: false, error: "Commandes fournisseur pas encore installées sur cette base (migration 20261211001000 à passer)." }, { status: 503, headers: NO_STORE }),
      };
    }
  }
  return { role };
}

export function ok(body: Record<string, unknown> = {}, status = 200): NextResponse {
  return NextResponse.json({ ok: true, ...body }, { status, headers: NO_STORE });
}

export function failure(err: unknown, where: string): NextResponse {
  if (err instanceof SupplierOrderError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status, headers: NO_STORE });
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") return NextResponse.json({ ok: false, error: "Introuvable." }, { status: 404, headers: NO_STORE });
  console.error(`[supplier-orders] ${where}:`, err instanceof Error ? err.message : err);
  return NextResponse.json({ ok: false, error: "Erreur du serveur : recharger la page pour voir ce qui a été enregistré." }, { status: 500, headers: NO_STORE });
}

export async function readBody(req: NextRequest): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
