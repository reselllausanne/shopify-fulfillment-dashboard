import type { NextRequest } from "next/server";
import { cachedLookupGtinOnline } from "@/lib/warehouseGtinLookup";
import { marketOffersReader } from "@/lib/warehouseMarketSource";
import { handlePartnerRequest } from "@/lib/warehouse/api/partner";
import { setLiveCatalogLookup } from "@/lib/warehouse/items";
import { setMarketOffersReader } from "@/lib/warehouse/pricing";
import { setChannelStatusReader } from "@/lib/warehouse/partnerView";
import { partnerChannelStatus } from "@/lib/partnerPortal/channels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Market reference: the main database's supplier offers when this module runs on a database of its own. */
setMarketOffersReader(marketOffersReader());
setChannelStatusReader(partnerChannelStatus);
/** The announcement form identifies a GTIN the same way the warehouse scan does (own tables first, then online). */
setLiveCatalogLookup(cachedLookupGtinOnline);

type Ctx = { params: Promise<{ path: string[] }> };

/** Partner warehouse API. `/api/partners/**` is public at proxy level: the partner session is checked in the handler. */
async function handle(req: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params;
  return handlePartnerRequest(req, path ?? []);
}

export const GET = handle;
export const POST = handle;
