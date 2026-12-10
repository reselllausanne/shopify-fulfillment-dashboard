/**
 * Pure: does a direct-delivery DELR still have to wait for the StockX link? Only while the StockX order is the sole
 * possible source of a parcel number. A shipment that already carries one (warehouse re-ship by Swiss Post, manual
 * shipment) is sent as it is; `force` and an already matched StockX order never wait.
 */
export function directDelrWaitsForStockxLink(params: {
  isDirect: boolean;
  force: boolean;
  allowDelrByMatch: boolean;
  trackingNumber: string | null | undefined;
}): boolean {
  if (!params.isDirect || params.force || params.allowDelrByMatch) return false;
  return String(params.trackingNumber ?? "").trim().length === 0;
}
