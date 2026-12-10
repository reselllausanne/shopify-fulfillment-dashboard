import { receiveShopifyReturnFromWarehouse, type WarehouseReturnReceipt } from "@/shopify/returns/opsReturnFlow";
import { openReturnDecisionTask, type SavTaskDetails } from "@/lib/sav/tasks";

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * A pair scanned back at the warehouse (plugged as the return opener in app/api/warehouse/[...path]/route.ts):
 *   1. the Shopify return file of the order is marked checked when the warehouse declared the pair checked,
 *      which unlocks the refund on the SAV order file (see receiveShopifyReturnFromWarehouse);
 *   2. the SAV return task is opened (or refreshed for the same pair).
 * Step 1 never throws, so the task is always attempted; a failure of step 2 is thrown to the hook, which turns it
 * into a message for the screen without undoing the return.
 */
export async function openWarehouseReturn(input: {
  channel: string | null;
  orderRef: string | null;
  lineId: string | null;
  details: Record<string, unknown>;
  by: string;
}): Promise<{ id: string; title: string; returnFile: WarehouseReturnReceipt }> {
  const d = input.details;
  const returnFile = await receiveShopifyReturnFromWarehouse({
    channel: input.channel,
    orderRef: input.orderRef,
    returnRef: str(d.returnRef),
    returnKind: str(d.returnKind),
    qcState: str(d.qcState),
    unitId: str(d.warehouseUnitId),
    labelCode: str(d.labelCode),
    boxCondition: str(d.boxCondition),
    note: str(d.note),
    by: input.by,
  });
  const task = await openReturnDecisionTask({ ...input, details: input.details as SavTaskDetails });
  return { id: task.id, title: task.title, returnFile };
}
