import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { failure, staffGate } from "@/lib/supplierOrders/http";
import { renderOrderPicture } from "@/lib/supplierOrders/pictureRender";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** The order as a picture with the photos, for WhatsApp (`?page=2` past six models). PNG; X-Pages says how many. */
export async function GET(req: NextRequest, ctx: Ctx) {
  const gate = await staffGate(req);
  if (gate.response) return gate.response;
  try {
    const { id } = await ctx.params;
    const pic = await renderOrderPicture(prisma, id, Number(req.nextUrl.searchParams.get("page") ?? 1));
    const name = `${pic.reference}${pic.pages > 1 ? `-${pic.page}` : ""}.png`.replace(/[^\w.-]+/g, "_");
    return new NextResponse(new Uint8Array(pic.png), {
      headers: {
        "Content-Type": "image/png",
        "Content-Disposition": `inline; filename="${name}"`,
        "Cache-Control": "no-store",
        "X-Pages": String(pic.pages),
      },
    });
  } catch (err) {
    return failure(err, "picture");
  }
}
