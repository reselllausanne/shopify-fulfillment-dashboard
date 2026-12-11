"use client";

import SupplierOrderPage from "@/app/warehouse/fournisseurs/[id]/page";
import { AdminFrame } from "../../_components/AdminFrame";

/** One supplier order in the Admin view (same screen as /warehouse/fournisseurs/[id]). */
export default function AdminSupplierOrderPage() {
  return (
    <AdminFrame>
      <SupplierOrderPage />
    </AdminFrame>
  );
}
