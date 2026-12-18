import { redirect } from "next/navigation";
import { isWarehouseModuleEnabled, isWarehouseShipLive } from "@/lib/warehouse/config";
import LegacyDirectDeliveryPage from "./LegacyDirectDeliveryPage";

export const dynamic = "force-dynamic";

/** Galaxus direct delivery is packed at Emballage once the warehouse really ships; the old screen stays until then. */
export default function ScanDirectDeliveryPage() {
  if (isWarehouseModuleEnabled() && isWarehouseShipLive()) redirect("/warehouse/emballage");
  return <LegacyDirectDeliveryPage />;
}
