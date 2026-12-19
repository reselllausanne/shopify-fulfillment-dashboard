import { NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { RETURN_RESTOCK_MOVED_MESSAGE } from "@/decathlon/returns/restockFromReturnLine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Restock from here is over: the warehouse is the single stock (the pair is scanned at the returns desk, where it
 * goes back on the shelves and asks for its price). 410 so an old screen says why.
 */
export async function POST() {
  return NextResponse.json({ ok: false, error: RETURN_RESTOCK_MOVED_MESSAGE }, { status: 410 });
}

/** Clears restock flags so you can run POST restock again (does not change SupplierVariant stock). */
export async function DELETE(_request: Request, { params }: { params: Promise<{ lineId: string }> }) {
  try {
    const { lineId } = await params;
    if (!lineId?.trim()) {
      return NextResponse.json({ ok: false, error: "Missing line id" }, { status: 400 });
    }

    const prismaAny = prisma as any;
    const row = await prismaAny.decathlonReturnLine.findUnique({
      where: { id: lineId.trim() },
      select: { id: true, restockAppliedAt: true },
    });
    if (!row) {
      return NextResponse.json({ ok: false, error: "Return line not found" }, { status: 404 });
    }
    if (!row.restockAppliedAt) {
      return NextResponse.json({ ok: true, cleared: false, message: "Was not marked restocked" });
    }

    await prismaAny.decathlonReturnLine.update({
      where: { id: row.id },
      data: {
        restockAppliedAt: null,
        restockSupplierVariantId: null,
      },
    });

    return NextResponse.json({ ok: true, cleared: true });
  } catch (error: any) {
    console.error("[DECATHLON][RETURNS][RESTOCK][DELETE]", error);
    return NextResponse.json(
      { ok: false, error: error?.message ?? "Clear restock failed" },
      { status: 500 }
    );
  }
}
