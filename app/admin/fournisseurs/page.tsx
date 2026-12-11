"use client";

import SupplierOrdersPage from "@/app/warehouse/fournisseurs/page";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Supplier orders in the Admin view. Same screen as /warehouse/fournisseurs, reachable with the warehouse module
 * off (api/supplier-orders only needs a staff session). Without the module, pairs are not scanned in at the
 * warehouse: « Marquer reçu (secours) » closes an order by hand.
 */
export default function AdminSupplierOrdersPage() {
  return (
    <AdminFrame>
      <SupplierOrdersPage />
    </AdminFrame>
  );
}
