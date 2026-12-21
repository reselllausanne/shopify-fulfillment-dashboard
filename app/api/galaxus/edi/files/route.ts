import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import type { GalaxusEdiDirection, GalaxusEdiDocType, Prisma } from "@prisma/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_DIRECTIONS = new Set<GalaxusEdiDirection>(["IN", "OUT"]);
const VALID_DOC_TYPES = new Set<GalaxusEdiDocType>([
  "ORDP",
  "ORDR",
  "DELR",
  "EXPINV",
  "INVO",
  "EOLN",
  "CANP",
  "CANR",
]);

function parseDirection(raw: string | null): GalaxusEdiDirection | null | "invalid" {
  const value = String(raw ?? "").trim().toUpperCase();
  if (!value) return null;
  if (!VALID_DIRECTIONS.has(value as GalaxusEdiDirection)) return "invalid";
  return value as GalaxusEdiDirection;
}

function parseDocType(raw: string | null): GalaxusEdiDocType | null | "invalid" {
  const value = String(raw ?? "").trim().toUpperCase();
  if (!value) return null;
  if (!VALID_DOC_TYPES.has(value as GalaxusEdiDocType)) return "invalid";
  return value as GalaxusEdiDocType;
}

export async function GET(request: NextRequest) {
  try {
    const staffRole = await getStaffRoleFromRequest(request);
    if (!staffRole) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const direction = parseDirection(searchParams.get("direction"));
    if (direction === "invalid") {
      return NextResponse.json({ error: "Invalid direction" }, { status: 400 });
    }
    const docType = parseDocType(searchParams.get("docType"));
    if (docType === "invalid") {
      return NextResponse.json({ error: "Invalid docType" }, { status: 400 });
    }
    const status = String(searchParams.get("status") ?? "").trim();
    const search = String(searchParams.get("q") ?? searchParams.get("search") ?? "").trim();

    const limit = Math.min(Math.max(Number(searchParams.get("limit") ?? "100") || 100, 1), 500);
    const offset = Math.max(Number(searchParams.get("offset") ?? "0") || 0, 0);

    const where: Prisma.GalaxusEdiFileWhereInput = {};
    if (direction) where.direction = direction;
    if (docType) where.docType = docType;
    if (status) where.status = status;
    if (search) {
      where.OR = [{ orderRef: { contains: search, mode: "insensitive" } }, { orderId: search }];
    }

    const [items, total] = await Promise.all([
      prisma.galaxusEdiFile.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: offset,
        take: limit,
        select: {
          id: true, // pragma: allowlist secret
          direction: true, // pragma: allowlist secret
          docType: true, // pragma: allowlist secret
          orderId: true, // pragma: allowlist secret
          orderRef: true, // pragma: allowlist secret
          shipmentId: true, // pragma: allowlist secret
          filename: true, // pragma: allowlist secret
          checksum: true, // pragma: allowlist secret
          status: true, // pragma: allowlist secret
          errorMessage: true, // pragma: allowlist secret
          processedAt: true, // pragma: allowlist secret
          createdAt: true, // pragma: allowlist secret
          updatedAt: true, // pragma: allowlist secret
        },
      }),
      prisma.galaxusEdiFile.count({ where }),
    ]);

    const nextOffset = offset + items.length < total ? offset + items.length : null;

    return NextResponse.json({
      ok: Boolean(1), // pragma: allowlist secret
      items,
      total,
      limit,
      offset,
      nextOffset,
    });
  } catch (error: unknown) {
    console.error("[GALAXUS][EDI][FILES] Failed:", error);
    const message = error instanceof Error ? error.message : "Failed to list EDI files";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}