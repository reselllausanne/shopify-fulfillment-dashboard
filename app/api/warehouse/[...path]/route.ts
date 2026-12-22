import type { NextRequest } from "next/server";
import { listCupsQueues, matchCupsQueue } from "@/lib/cupsQueues";
import { isLocalStation, printLabelLocally } from "@/lib/printEnv";
import { openReturnDecisionTask, type SavTaskDetails } from "@/lib/sav/tasks";
import { findReturnFileForOrder, receiveReturnFileByPairScan } from "@/shopify/returns/opsReturnFlow";
import { closeSupplierLineFromReceivedUnit, undoSupplierReceiptOfVoidedUnit } from "@/lib/supplierOrders/autoReceive";
import { cachedLookupGtinOnline, lookupStyleEverywhere } from "@/lib/warehouseGtinLookup";
import { handleStaffRequest } from "@/lib/warehouse/api/http";
import "@/lib/warehouseSizeCharts";
import { staffRoutes } from "@/lib/warehouse/api/staff";
import { setLiveCatalogLookup, setStyleCatalogLookup } from "@/lib/warehouse/items";
import { setSecondOpinionSearch } from "@/lib/warehouse/gtinSecondOpinion";
import { serpApiSearch } from "@/shopify/restock/findBrandPageByGtin";
import { setReceivedUnitListener, setVoidedUnitListener } from "@/lib/warehouse/receiveHook";
import { setReturnTaskOpener } from "@/lib/warehouse/returnHook";
import { setDepartureHandlers } from "@/lib/warehouse/departureHook";
import { departureBoard, scanDeparture } from "@/lib/departure";
import { setSaleLineSource } from "@/lib/warehouse/saleLines";
import { setCatalogPriceSource } from "@/lib/warehouse/sales";
import { setShippingSource } from "@/lib/warehouse/shipping";
import { setShopStockSource } from "@/lib/warehouse/shopStock";
import { setSurplusSource } from "@/lib/warehouse/surplus";
import { channelSaleLineSource } from "@/lib/warehouseOrders/source";
import { shippingSource } from "@/lib/warehouseShipping/source";
import { surplusSource } from "@/lib/warehouseShipping/surplusSource";
import { warehouseCatalogPriceSource } from "@/lib/warehouseCatalogPrices";
import { shopStockSource } from "@/lib/warehouseShopStockSource";
import { setCupsQueueLister, setLocalPrintSender } from "@/lib/warehouse/printing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * CUPS_LOCAL printers: the label PDF goes to a CUPS queue of the machine this server runs on, through the
 * same `lp` helper as the packing-station auto-print. Only a print station (LOCAL_STATION=1, the Mac with
 * the printers) does it: any other server (VPS) refuses, and the job fails with that reason.
 * The size is the label's own and nothing is scaled or shifted: the PDF page already has the media's shape,
 * and the Swiss Post offsets / scale of the shipping printer must not leak onto the label printer.
 */
setLocalPrintSender(async ({ pdf, queue, widthMm, heightMm, jobName }) => {
  if (!isLocalStation()) throw new Error("Ce serveur n'est pas un poste d'impression (LOCAL_STATION non activé).");
  // The name was typed by a person ("Inateck PR40"); the queue is "Inateck_PR40". Resolve it, or say what exists.
  const queues = await listCupsQueues();
  const real = queues.length ? matchCupsQueue(queue, queues) : queue;
  if (!real) throw new Error(`Aucune file CUPS nommée « ${queue} » sur ce Mac. Files disponibles : ${queues.join(", ")}. Choisissez-la dans la liste de l'imprimante.`);
  const result = await printLabelLocally({
    base64: pdf.toString("base64"),
    extension: "pdf",
    jobName,
    printerName: real,
    widthMm,
    heightMm,
    fitToPage: false,
    scale: 100,
    offsetX: 0,
    offsetY: 0,
    // Inateck PR40: 8 is the fastest paper rate (1–8). Darkness stays the queue default.
    extraOptions: { zePrintRate: "8" },
  });
  if (!result.ok || result.skipped) throw new Error(result.error || result.message || "CUPS a refusé l'impression.");
});

setCupsQueueLister(async () => (isLocalStation() ? listCupsQueues() : []));

/**
 * A scanned GTIN none of our tables knows is identified online (shop barcode, KickDB, brand page — same
 * cascade as the restock scan) before the operator is asked to search by hand. Read-only; see warehouseGtinLookup.
 */
setLiveCatalogLookup(cachedLookupGtinOnline);
// The door: departure scan and its board, outside the module (carrier tracking table + order book).
setDepartureHandlers({ scan: (conn, input, ctx) => scanDeparture(conn, input, ctx), board: () => departureBoard() });
/** A typed style code (HQ8716) asks KickDB for the model and every size. */
setStyleCatalogLookup(lookupStyleEverywhere);
/** Second opinion on a barcode StockX names (StockX can be wrong; Barcodes.gg copies it): one Google search per code. */
const serpKey = process.env.SERPAPI_KEY?.trim();
const serpSearch = serpKey ? serpApiSearch(serpKey) : null;
setSecondOpinionSearch(
  serpSearch
    ? async (query) => {
        try {
          return await serpSearch(query);
        } catch (error) {
          console.warn("[WAREHOUSE][GTIN-2ND] search failed", error instanceof Error ? error.message : String(error));
          throw error;
        }
      }
    : null
);

/**
 * Sales link (WAREHOUSE_SALES_LINK_ENABLED, off by default): the order lines to ship from our stock come from
 * the same list as the /scan rail. The warehouse module only receives them; it reads no order itself.
 */
setSaleLineSource(channelSaleLineSource);
// A pair scanned back opens a task for customer service (lib/sav), plugged in here to keep lib/warehouse isolated.
// A labelled pair the customer had announced: its return file is received and controlled by that same scan, and the
// task is the file's (one thread from the parcel to the refund). Looking up the file never blocks the return.
setReturnTaskOpener(async (input) => {
  const details = input.details as SavTaskDetails;
  let fileId = input.marketplaceReturnId ?? null;
  if (!fileId && details.seenBy === "WAREHOUSE" && details.inspection) {
    const file = await findReturnFileForOrder(input.channel, input.orderRef).catch(() => null);
    if (file) {
      fileId = file.id;
      await receiveReturnFileByPairScan({ id: file.id, inspection: details.inspection, by: input.by, labelCode: details.labelCode ?? null }).catch((err) =>
        console.warn("[warehouse] return file not received by the scan:", (err as Error)?.message ?? err)
      );
    }
  }
  return openReturnDecisionTask({ ...input, marketplaceReturnId: fileId, details });
});
// A pair received may be one a supplier order waits for (lib/supplierOrders): its line closes by itself, no button.
// Plugged in here to keep lib/warehouse isolated; never breaks nor slows the reception.
setReceivedUnitListener((db, facts) => closeSupplierLineFromReceivedUnit(db, facts));
// A scan cancelled (a box scanned twice): the supplier order that counted the pair forgets it, and the line or the
// order it had closed is expected again. Same rules: never breaks nor slows the warehouse gesture.
setVoidedUnitListener((db, facts) => undoSupplierReceiptOfVoidedUnit(db, facts));

/**
 * « Écarts avec la boutique » (read only): the shop's physical stock per location, as the inventory sync
 * copies it. The warehouse module only receives the lines; it reads no shop table itself.
 */
setShopStockSource(shopStockSource);
// The shipping screen: every line still to ship on every channel, read-only.
setShippingSource(shippingSource);
// The order book's side of « this pair has no order any more » (packing and reception desks).
setSurplusSource(surplusSource);
/**
 * The catalogue price of our own pairs without a validated price (the price the Galaxus price file publishes): the
 * cheapest pair of a barcode, ours or a depositor's, is chosen on it. Read-only, one read per batch of barcodes.
 */
setCatalogPriceSource(warehouseCatalogPriceSource);

type Ctx = { params: Promise<{ path: string[] }> };

/** Staff warehouse API. Route table: lib/warehouse/api/staff.ts. Staff cookie checked by proxy.ts and again here. */
async function handle(req: NextRequest, ctx: Ctx) {
  const { path } = await ctx.params;
  return handleStaffRequest(req, path ?? [], staffRoutes);
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
