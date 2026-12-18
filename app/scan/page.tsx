import { redirect } from "next/navigation";
import { isWarehouseModuleEnabled, isWarehouseShipLive } from "@/lib/warehouse/config";
import LegacyScanPage from "./LegacyScanPage";

export const dynamic = "force-dynamic";

/** Once the warehouse really ships (module on, WAREHOUSE_SHIP_LIVE=1), the old scan screen gives way to Emballage. */
export default function ScanPage() {
  if (isWarehouseModuleEnabled() && isWarehouseShipLive()) redirect("/warehouse/emballage");
  return <LegacyScanPage />;
}
