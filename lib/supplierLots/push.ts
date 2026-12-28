import { resolveAppOriginForPartnerJobs } from "@/app/lib/partnerJobOrigin";
import { LOT_SUPPLIER_KEY } from "./core";

/**
 * Sends changed lot rows to Galaxus: their product sheets into the daily product file (new or renamed rows only),
 * then stock and price. Runs after the answer to the page; a failure is logged and the next regular run catches up.
 */
export function pushLots(providerKeys: string[], opts: { sheets: boolean }): void {
  if (!providerKeys.length) return;
  void (async () => {
    const origin = resolveAppOriginForPartnerJobs(null) ?? "http://127.0.0.1:3000";
    if (opts.sheets) {
      const { rebuildMasterSpecsSnapshot } = await import("@/galaxus/exports/masterSpecsSnapshot");
      await rebuildMasterSpecsSnapshot({ supplier: LOT_SUPPLIER_KEY, providerKeys }).catch((e) => console.error("[supplier-lots] sheets failed", e?.message ?? e));
    }
    const { pushMarketplaceStockForProviderKeys } = await import("@/inventory/marketplaceStockSync");
    const res = await pushMarketplaceStockForProviderKeys({ providerKeys, origin, galaxusOnly: true });
    const { startFeedPushAsync } = await import("@/galaxus/ops/feedPipelineCore");
    await startFeedPushAsync({ origin, scope: "price", triggerSource: "inventory-sync" });
    console.info("[supplier-lots] sent", { keys: providerKeys.length, ok: res.ok, galaxus: res.galaxus });
  })().catch((e) => console.error("[supplier-lots] push failed", e?.message ?? e));
}
